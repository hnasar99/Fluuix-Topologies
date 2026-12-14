import { readFileSync } from "node:fs";

import { MeshWallet } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import type { PreprodRecord } from "../liveState.js";
import { makeAgentApi, parseRequest } from "./agentApi.js";

// Hybrid CIP-30 mode (post-submission): request validation and the access-code gate.

const CODE = "test-code-not-a-secret";
const record = JSON.parse(readFileSync(new URL("../../../frontend/public/preprod.json", import.meta.url), "utf8")) as PreprodRecord;
const empty = (async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

async function playerAddress(): Promise<string> {
  const brew = MeshWallet.brew();
  const words = Array.isArray(brew) ? brew : String(brew).split(" ");
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
  await wallet.init();
  return wallet.getChangeAddress();
}

describe("hybrid API requests", () => {
  it("parses a register build for the played company, and refuses one that leaves it out", async () => {
    const address = await playerAddress();
    const ok = parseRequest({ action: "hybrid-build", op: "register", player: { company: "Cuyo", address }, leg: { debtor: "cuyo", creditor: "andes", amount: 10 } }, 500);
    expect(ok).toEqual({ action: "hybrid-build", op: "register", player: { company: "cuyo", address }, leg: { debtor: "cuyo", creditor: "andes", amount: 10 } });
    expect(() => parseRequest({ action: "hybrid-build", op: "register", player: { company: "cuyo", address }, leg: { debtor: "sur", creditor: "andes", amount: 10 } }, 500)).toThrow(/company you play/);
    expect(() => parseRequest({ action: "hybrid-build", op: "register", player: { company: "cuyo", address }, leg: { debtor: "cuyo", creditor: "cuyo", amount: 10 } }, 500)).toThrow(/differ/);
  });

  it("checks the wallet address: preprod key addresses only", () => {
    const base = { action: "hybrid-build", op: "register", leg: { debtor: "cuyo", creditor: "andes", amount: 10 } };
    expect(() => parseRequest({ ...base, player: { company: "cuyo", address: "addr_test1wzuhyzuvkzh4zfrlvpcv29y7tjklwdx07kryav3ewg0reaql487j0" } }, 500)).toThrow(/player.address/);
    expect(() => parseRequest({ ...base, player: { company: "cuyo", address: "nope" } }, 500)).toThrow(/player.address/);
    expect(() => parseRequest({ ...base, player: { company: "atlantis", address: record.wallets[0]!.address } }, 500)).toThrow(/unknown company/);
  });

  it("parses settle builds and caps hybrid-fund at the per-action policy", async () => {
    const address = await playerAddress();
    const hash = "b".repeat(64);
    const settle = parseRequest({ action: "hybrid-build", op: "settle", player: { company: "cuyo", address }, legs: [{ debtor: "cuyo", creditor: "andes", amount: 5 }], registered: [hash] }, 500);
    expect(settle).toMatchObject({ op: "settle", registered: [hash] });
    expect(() => parseRequest({ action: "hybrid-build", op: "settle", player: { company: "cuyo", address }, legs: [{ debtor: "cuyo", creditor: "andes", amount: 5 }], registered: ["x"] }, 500)).toThrow(/64 hex/);
    expect(parseRequest({ action: "hybrid-fund", player: { company: "cuyo", address }, amount: 50 }, 500)).toMatchObject({ action: "hybrid-fund", amount: 50 });
    expect(() => parseRequest({ action: "hybrid-fund", player: { company: "cuyo", address }, amount: 501 }, 500)).toThrow(/amount/);
  });

  it("parses a submit with CBOR hex and a ticket, and refuses anything else", () => {
    const ok = parseRequest({ action: "hybrid-submit", tx: "84A4", witness: "a100", ticket: "abc.def" }, 500);
    expect(ok).toEqual({ action: "hybrid-submit", tx: "84a4", witness: "a100", ticket: "abc.def" });
    expect(parseRequest({ action: "hybrid-submit", tx: "84a4", ticket: "abc.def" }, 500)).toMatchObject({ witness: undefined });
    expect(() => parseRequest({ action: "hybrid-submit", tx: "zz", ticket: "abc.def" }, 500)).toThrow(/CBOR/);
    expect(() => parseRequest({ action: "hybrid-submit", tx: "84a", ticket: "abc.def" }, 500)).toThrow(/CBOR/);
    expect(() => parseRequest({ action: "hybrid-submit", tx: "84a4", ticket: "no-dot" }, 500)).toThrow(/ticket/);
  });

  it("puts every hybrid action behind the access code (401 ACCESS_CODE_REQUIRED)", async () => {
    const address = await playerAddress();
    const env = { SIGNING_ENABLED: "true", BLOCKFROST_URL: "https://up.example", DEMO_ACCESS_CODE: CODE };
    const api = makeAgentApi({ record, env, fetchImpl: empty });
    const bodies = [
      { action: "hybrid-build", op: "register", player: { company: "cuyo", address }, leg: { debtor: "cuyo", creditor: "andes", amount: 10 } },
      { action: "hybrid-submit", tx: "84a4", ticket: "abc.def" },
      { action: "hybrid-fund", player: { company: "cuyo", address }, amount: 5 },
    ];
    for (const body of bodies) {
      for (const code of [undefined, "", "wrong"]) {
        const pre = await api.precheck(body, "7.7.7.7", code);
        expect(pre.ok).toBe(false);
        if (!pre.ok) expect(pre.status).toBe(401);
      }
    }
    const withCode = await api.precheck(bodies[0], "7.7.7.8", CODE);
    expect(withCode.ok).toBe(true);
  });
});
