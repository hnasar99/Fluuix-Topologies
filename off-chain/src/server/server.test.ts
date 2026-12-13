import { describe, expect, it } from "vitest";

import { readFileSync } from "node:fs";

import { capitalParts, FEE_MARGIN, foldChange, type LiveMandate } from "../capital.js";
import { DEMO_NAMES } from "../demoNames.js";
import { DEMO_WALLETS } from "../demoWallets.js";
import type { PreprodRecord } from "../liveState.js";
import { makeAgentApi, parseRequest } from "./agentApi.js";
import { makeBlockfrostProxy, NETTING_STAKE } from "./blockfrostProxy.js";
import { allow, clientIp, resetLimits } from "./guards.js";

const record = JSON.parse(readFileSync(new URL("../../../frontend/public/preprod.json", import.meta.url), "utf8")) as PreprodRecord;
const wallet = record.wallets[0]!.address;
const tx = "a".repeat(64);

function fakeFetch(calls: string[]) {
  return (async (url: string) => {
    calls.push(String(url));
    return new Response(JSON.stringify([{ ok: true }]), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

describe("Blockfrost proxy", () => {
  it("allows only the dashboard's paths and the demo's own addresses", () => {
    const proxy = makeBlockfrostProxy({ upstream: "https://up.example/api/v0", record: record as never, fetchImpl: fakeFetch([]) });
    expect(proxy.refuse("/addresses/" + wallet + "/utxos")).toBeNull();
    expect(proxy.refuse("/addresses/" + record.mandates[0]!.address + "/transactions")).toBeNull();
    expect(proxy.refuse("/txs/" + tx + "/utxos")).toBeNull();
    expect(proxy.refuse("/txs/" + tx)).toBeNull();
    expect(proxy.refuse("/blocks/latest")).toBeNull();
    expect(proxy.refuse("/accounts/" + NETTING_STAKE + "/withdrawals")).toBeNull();
    expect(proxy.refuse("/addresses/addr_test1qqqqqq/utxos")).toBe("address not part of the demo");
    expect(proxy.refuse("/accounts/stake_test1uzzzz/withdrawals")).toBe("account not part of the demo");
    expect(proxy.refuse("/tx/submit")).toBe("path not allowed");
    expect(proxy.refuse("/pools")).toBe("path not allowed");
    expect(proxy.refuse("/txs/" + tx + "/../../pools")).toBe("path not allowed");
  });

  it("sends the key only upstream, keeps safe query keys and caches for 15 s", async () => {
    resetLimits();
    const calls: string[] = [];
    const proxy = makeBlockfrostProxy({ upstream: "https://up.example/api/v0/", projectId: "secret", record: record as never, fetchImpl: fakeFetch(calls) });
    const query = new URLSearchParams({ page: "1", evil: "x", order: "desc" });
    const first = await proxy.handle("addresses/" + wallet + "/utxos", query, "1.1.1.1", 1_000);
    expect(first.status).toBe(200);
    expect(first.body).not.toContain("secret");
    expect(calls).toEqual(["https://up.example/api/v0/addresses/" + wallet + "/utxos?page=1&order=desc"]);
    const second = await proxy.handle("addresses/" + wallet + "/utxos", query, "1.1.1.1", 10_000);
    expect(second.headers["x-cache"]).toBe("hit");
    expect(calls.length).toBe(1);
    await proxy.handle("addresses/" + wallet + "/utxos", query, "1.1.1.1", 17_000);
    expect(calls.length).toBe(2);
    const refused = await proxy.handle("pools", new URLSearchParams(), "1.1.1.1");
    expect(refused.status).toBe(403);
  });

  it("rate limits per IP", async () => {
    resetLimits();
    const proxy = makeBlockfrostProxy({ upstream: "https://up.example", record: record as never, perMinute: 2, fetchImpl: fakeFetch([]) });
    const go = () => proxy.handle("blocks/latest", new URLSearchParams(), "9.9.9.9", 50_000);
    expect((await go()).status).toBe(200);
    expect((await go()).status).toBe(200);
    expect((await go()).status).toBe(429);
  });
});

describe("guards", () => {
  it("reads the client IP from the platform headers", () => {
    expect(clientIp({ "x-forwarded-for": "8.8.8.8, 10.0.0.1" })).toBe("8.8.8.8");
    expect(clientIp({ "x-real-ip": "7.7.7.7" })).toBe("7.7.7.7");
    expect(clientIp({}, "fallback")).toBe("fallback");
  });
  it("forgets calls outside the window", () => {
    resetLimits();
    expect(allow("k", 1, 1000, 0)).toBe(true);
    expect(allow("k", 1, 1000, 500)).toBe(false);
    expect(allow("k", 1, 1000, 1500)).toBe(true);
  });
});

describe("agent API", () => {
  it("validates requests and the per-action policy", () => {
    expect(parseRequest({ action: "agent", instruction: "You choose" }, 500)).toEqual({ action: "agent", instruction: "You choose", lang: "en" });
    expect(parseRequest({ action: "capital", moves: [{ source: "Andes", total: 40, split: [{ to: "sur", pct: 50 }, { to: "pampeana", pct: 50 }] }] }, 500).action).toBe("capital");
    expect(() => parseRequest({ action: "capital", moves: [{ source: "andes", total: 900, split: [{ to: "sur", pct: 100 }] }] }, 500)).toThrow(/whole number/);
    expect(() => parseRequest({ action: "capital", moves: [{ source: "mallory", total: 10, split: [{ to: "sur", pct: 100 }] }] }, 500)).toThrow(/unknown company/);
    expect(() => parseRequest({ action: "rerun", legs: [{ debtor: "andes", creditor: "sur", amount: 1 }] }, 500)).toThrow(/2 to 5/);
    expect(() => parseRequest({ action: "drain" }, 500)).toThrow(/action/);
    expect(() => parseRequest({ action: "agent", instruction: "x".repeat(301) }, 500)).toThrow(/too long/);
  });

  it("refuses to sign when the kill switch is off", async () => {
    const api = makeAgentApi({ record, env: { SIGNING_ENABLED: "false", BLOCKFROST_URL: "https://up.example" }, fetchImpl: fakeFetch([]) });
    const pre = await api.precheck({ action: "agent" }, "1.2.3.4");
    expect(pre.ok).toBe(false);
    if (!pre.ok) expect(pre.status).toBe(503);
  });

  it("counts the daily cap on chain and answers 429 over it", async () => {
    resetLimits();
    const now = Math.floor(Date.now() / 1000);
    const many = Array.from({ length: 100 }, (_, i) => ({ tx_hash: i.toString(16).padStart(64, "0"), block_time: now }));
    const fetchImpl = (async (url: string) =>
      new Response(JSON.stringify(String(url).includes("/mempool/") ? [] : many), { status: 200 })) as unknown as typeof fetch;
    const api = makeAgentApi({ record, env: { SIGNING_ENABLED: "true", BLOCKFROST_URL: "https://up.example", DAILY_TX_CAP: "80" }, fetchImpl });
    const pre = await api.precheck({ action: "agent" }, "5.6.7.8");
    expect(pre.ok).toBe(false);
    if (!pre.ok) expect(pre.body.error).toBe("daily_cap");
  });
});

describe("Capital change", () => {
  it("folds the fee inputs' leftover into the mandate output instead of a datum-less change output", () => {
    const fold = foldChange({
      fee: 400_000n,
      selectedInputs: [{ txHash: tx, outputIndex: 1, value: { lovelace: 3_000_000n } }],
      change: [{ value: { lovelace: 1_600_000n } }],
    });
    expect(fold.fee).toBe(400_000n + FEE_MARGIN);
    expect(fold.extraLovelace).toBe(1_600_000n - FEE_MARGIN);
    expect(fold.inputs).toEqual([{ txHash: tx, outputIndex: 1 }]);
    expect(() => foldChange({ fee: 1n, selectedInputs: [], change: [{ value: { lovelace: 5_000_000n, ["ab".repeat(28)]: 3n } }] })).toThrow(/tokens/);
  });

  it("adds the folded lovelace to the continuing mandate output, which keeps its datum", () => {
    const terms = {
      owner: "11".repeat(28),
      agent: "22".repeat(28),
      canSettleNetting: true,
      maxAmountPerTx: 1_000_000n,
      maxAmountPerPeriod: 1_000_000n,
      periodLength: 0n,
      periodStart: 0n,
      spentInPeriod: 0n,
      allowedScripts: [record.mandates[1]!.hash],
      expiry: BigInt(Date.now() + 86_400_000),
      revoked: false,
      assetPolicy: record.deployment.mockPolicy,
      assetName: record.deployment.mockTokenName,
    };
    const unit = record.deployment.mockPolicy + record.deployment.mockTokenName;
    const nft = record.mandates[0]!.hash + "6d616e64617465";
    const utxo = {
      input: { txHash: tx, outputIndex: 0 },
      output: { address: record.mandates[0]!.address, amount: [{ unit: "lovelace", quantity: "5000000" }, { unit: nft, quantity: "1" }, { unit, quantity: "100" }] },
    };
    const source = { ...record.mandates[0]!, terms, utxo, hold: 100n, total: 100n } as unknown as LiveMandate;
    const target = { ...record.mandates[1]!, terms, utxo, hold: 0n, total: 0n } as unknown as LiveMandate;
    const plan = { ok: true, source: "andes", total: 10n, legs: [{ to: record.mandates[1]!.id, address: record.mandates[1]!.address, amount: 10n }], checks: [], nextSpent: 10n, nextStart: 0n };
    const collateralUtxo = { input: { txHash: "b".repeat(64), outputIndex: 0 }, output: { address: wallet, amount: [{ unit: "lovelace", quantity: "5000000" }] } };
    const parts = capitalParts({ deployment: record.deployment, source, destinations: [source, target], plan, signerHash: terms.owner, collateralUtxo: collateralUtxo as never, from: 0, until: 1, extraLovelace: 1_234_567n });
    const text = JSON.stringify(parts, (_, value) => (typeof value === "bigint" ? value.toString() : value));
    const back = (parts as unknown[]).map((part) => JSON.stringify(part, (_, value) => (typeof value === "bigint" ? value.toString() : value))).find((json) => json.includes("mandate-change"));
    expect(back).toBeDefined();
    expect(back).toContain(String(5_000_000n + 1_234_567n));
    expect(back).toContain("plutus_data");
    expect(text).not.toContain(wallet.slice(0, 40) + '"');
  });
});

describe("demo names", () => {
  it("match the demo wallets, so the browser needs no keys", () => {
    expect(DEMO_NAMES).toEqual(DEMO_WALLETS.map((item) => ({ id: item.id, name: item.name })));
  });
});
