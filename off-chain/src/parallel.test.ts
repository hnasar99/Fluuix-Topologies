import { describe, expect, it } from "vitest";

import { makeLabeler } from "./labels.js";
import { disjoint, planBatches, viewOf, type PlanNode } from "./parallel.js";
import { contention, parseRequest, wantedOwners } from "./server/agentApi.js";

const node = (id: string, resources: string[], needs: string[] = [], chainable = true): PlanNode => ({ id, label: id, kind: "x", resources, needs, chainable });

describe("batch planner", () => {
  it("puts disjoint txs in one batch and chains the settlement behind them", () => {
    const plan = planBatches([node("reg0", ["wallet:andes"]), node("reg1", ["wallet:sur"]), node("reg2", ["wallet:pampeana"]), node("settle", ["wallet:andes"], ["reg0", "reg1", "reg2"])]);
    expect(plan.batches).toEqual([["reg0", "reg1", "reg2"], ["settle"]]);
    expect(plan.edges.filter((edge) => edge.to === "settle")).toHaveLength(3);
    expect(plan.edges.find((edge) => edge.from === "reg0" && edge.to === "settle")).toMatchObject({ why: "data", shared: ["wallet:andes"], chained: true });
  });

  it("splits txs that spend from the same mandate into later batches and marks them as waiting for a block", () => {
    const plan = planBatches([node("a", ["wallet:andes", "mandate:andes"], [], false), node("b", ["wallet:sur"], [], false), node("c", ["wallet:andes", "mandate:andes"], [], false)]);
    expect(plan.batches).toEqual([["a", "b"], ["c"]]);
    expect(plan.edges).toEqual([{ from: "a", to: "c", why: "resource", shared: ["wallet:andes", "mandate:andes"], chained: false }]);
  });

  it("is a proper coloring: no batch holds two conflicting txs", () => {
    const nodes = [node("a", ["r1"]), node("b", ["r1", "r2"]), node("c", ["r2"]), node("d", ["r3"]), node("e", ["r3", "r1"], ["d"])];
    const plan = planBatches(nodes);
    for (const edge of plan.edges) expect(plan.batchOf[edge.from]).toBeLessThan(plan.batchOf[edge.to]!);
    expect(plan.batches).toEqual([["a", "d"], ["b"], ["c", "e"]]);
  });
});

const record = {
  deployment: { obligationAddress: "addr_obl", settingsAddress: "addr_set", operatorAddress: "addr_op" },
  wallets: [{ id: "andes", address: "addr_w_andes" }],
  mandates: [{ id: "andes", address: "addr_m_andes" }],
};

const built = (hash: string, inputs: { txHash: string; outputIndex: number; address: string; value: Record<string, bigint>; datum?: string }[], outputs: typeof inputs, redeemers: { tag: string; index: number; data: string; label?: string }[] = []) =>
  ({ txHash: hash, fee: 200000n, inputs, outputs, redeemers, referenceInputs: [{ txHash: "ee", outputIndex: 0, address: "addr_set", value: { lovelace: 2n }, datum: "d" }] }) as never;

describe("eUTXO view", () => {
  const label = makeLabeler(record);
  it("is read from the built body: owners, datum, redeemer name, chained inputs", () => {
    const tx = built(
      "tx2",
      [
        { txHash: "tx1", outputIndex: 0, address: "addr_obl", value: { lovelace: 3n, nft: 1n }, datum: "d" },
        { txHash: "zz", outputIndex: 1, address: "addr_m_andes", value: { lovelace: 5_000_000n, mock: 40n }, datum: "d" },
      ],
      [{ txHash: "tx2", outputIndex: 0, address: "addr_m_andes", value: { lovelace: 5_000_000n, mock: 30n }, datum: "d" }],
      [{ tag: "SPEND", index: 1, data: "d87b80", label: "mandate" }],
    );
    const view = viewOf({ id: "reg", built: tx, batch: 1, batchSize: 1, mockUnit: "mock", label, planned: new Set(["tx1"]) });
    expect(view.inputs[0]).toMatchObject({ owner: "", kind: "obligation", datum: true, spendsUnconfirmedOf: "tx1", ref: "tx1#0" });
    expect(view.inputs[1]).toMatchObject({ owner: "andes", kind: "mandate", mock: "40", redeemer: "Capital" });
    expect(view.outputs[0]).toMatchObject({ owner: "andes", kind: "mandate", mock: "30", datum: true });
    expect(view.referenceInputs[0]).toMatchObject({ kind: "settings", datum: true });
    expect(view.chainedFrom).toEqual(["tx1"]);
  });

  it("reports whether a batch shares inputs", () => {
    const a = built("a", [{ txHash: "x", outputIndex: 0, address: "addr_w_andes", value: {} }], []);
    const b = built("b", [{ txHash: "y", outputIndex: 0, address: "addr_w_andes", value: {} }], []);
    const c = built("c", [{ txHash: "x", outputIndex: 0, address: "addr_w_andes", value: {} }], []);
    expect(disjoint([a, b])).toBe(true);
    expect(disjoint([a, c])).toBe(false);
  });
});

describe("contention", () => {
  it("names the UTxO the ledger refused", () => {
    const ref = "ab".repeat(32);
    expect(contention('BadInputsUTxO {"txId":"' + ref + '","index":2}')).toContain("UTxO abababab…#2");
    expect(contention("something else")).toBe("something else");
  });
  it("knows whose UTxOs a request spends", () => {
    const request = parseRequest({ action: "capital", moves: [{ source: "andes", total: 5, split: [{ to: "sur", pct: 100 }] }] }, 500);
    expect([...wantedOwners(request)!]).toEqual(["wallet:andes", "mandate:andes"]);
    expect(wantedOwners(parseRequest({ action: "agent" }, 500))).toBeNull();
  });
  it("accepts the hashes of registrations already confirmed", () => {
    const legs = [{ debtor: "andes", creditor: "sur", amount: 5 }, { debtor: "sur", creditor: "pampeana", amount: 4 }];
    const ok = parseRequest({ action: "rerun", legs, registered: ["a".repeat(64), null] }, 500);
    expect(ok).toMatchObject({ registered: ["a".repeat(64), null] });
    expect(() => parseRequest({ action: "rerun", legs, registered: ["zz", null] }, 500)).toThrow();
  });
});
