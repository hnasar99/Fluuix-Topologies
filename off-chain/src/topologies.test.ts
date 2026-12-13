import { describe, expect, it } from "vitest";

import {
  applyNetting,
  checkCapital,
  parseInstruction,
  planBalancer,
  selectTopology,
  simulatePool,
  splitAmounts,
  type MandateLimits,
} from "./topologies.js";

const companies = [
  { id: "andes", name: "Andes Granos" },
  { id: "sur", name: "Sur Textil" },
  { id: "pampeana", name: "Pampeana Logística" },
  { id: "litoral", name: "Litoral Aceites" },
];

const mandate = (id: string, allowed: string[], hold = 1_000): MandateLimits => ({
  id,
  allowed,
  maxPerTx: 500,
  periodLeft: 800,
  hold,
  active: true,
});

const mandates = [
  mandate("andes", ["sur", "pampeana"]),
  mandate("sur", ["andes", "pampeana"]),
  mandate("pampeana", ["andes", "sur"]),
];

const ring = [
  { debtor: "andes", creditor: "sur", amount: 100 },
  { debtor: "sur", creditor: "pampeana", amount: 80 },
  { debtor: "pampeana", creditor: "andes", amount: 70 },
];

describe("parseInstruction", () => {
  it("reads a split with a remainder", () => {
    expect(parseInstruction("Distribuí 40 de Andes: 50% a Sur y el resto a Pampeana", companies)).toEqual({
      kind: "split",
      source: "andes",
      total: 40,
      split: [
        { to: "sur", pct: 50 },
        { to: "pampeana", pct: 50 },
      ],
    });
  });

  it("reads equal parts and a single destination", () => {
    expect(parseInstruction("repartí 90 de sur en partes iguales entre Andes y Pampeana", companies)).toMatchObject({
      kind: "split",
      source: "sur",
      split: [
        { to: "andes", pct: 50 },
        { to: "pampeana", pct: 50 },
      ],
    });
    expect(parseInstruction("pasá 10 de Pampeana a Andes", companies)).toMatchObject({
      kind: "split",
      split: [{ to: "andes", pct: 100 }],
    });
  });

  it("reads topology keywords and the automatic mode", () => {
    expect(parseInstruction("neteá lo que haya", companies).kind).toBe("netting");
    expect(parseInstruction("balanceá las tesorerías", companies).kind).toBe("balancer");
    expect(parseInstruction("simulá el pool rotativo", companies).kind).toBe("pool");
    expect(parseInstruction("elegí vos la topología", companies).kind).toBe("auto");
  });

  it("reads English instructions", () => {
    expect(parseInstruction("Distribute 40 from Andes: 50% to Sur, rest to Pampeana", companies, "en")).toEqual({
      kind: "split",
      source: "andes",
      total: 40,
      split: [
        { to: "sur", pct: 50 },
        { to: "pampeana", pct: 50 },
      ],
    });
    expect(parseInstruction("send 90 from Sur equally between Andes and Pampeana", companies, "en")).toMatchObject({
      kind: "split",
      split: [
        { to: "andes", pct: 50 },
        { to: "pampeana", pct: 50 },
      ],
    });
    expect(parseInstruction("move 10 from Pampeana to Andes", companies, "en")).toMatchObject({ split: [{ to: "andes", pct: 100 }] });
    expect(parseInstruction("You choose the topology", companies, "en").kind).toBe("auto");
    expect(parseInstruction("Net what is open", companies, "en").kind).toBe("netting");
    expect(parseInstruction("Rebalance the mandates", companies, "en").kind).toBe("balancer");
    expect(parseInstruction("Simulate the rotating pool", companies, "en").kind).toBe("pool");
  });

  it("explains what it does not understand", () => {
    expect(parseInstruction("Distribuí 40 de Mendoza: 50% a Sur", companies)).toMatchObject({ kind: "unknown" });
    expect(parseInstruction("hola", companies).kind).toBe("unknown");
  });
});

describe("capital checks", () => {
  it("passes inside the caps and the allowlist", () => {
    expect(checkCapital(mandates[0], 40, [{ to: "sur", pct: 50 }, { to: "pampeana", pct: 50 }]).every((c) => c.ok)).toBe(true);
  });

  it("refuses over the per-transaction cap", () => {
    const checks = checkCapital(mandates[0], 600, [{ to: "sur", pct: 100 }]);
    expect(checks.find((c) => c.id === "perTx")?.ok).toBe(false);
  });

  it("refuses a destination outside allowed_scripts", () => {
    const checks = checkCapital(mandates[0], 40, [{ to: "litoral", pct: 100 }]);
    expect(checks.find((c) => c.id === "allowlist")?.ok).toBe(false);
  });

  it("splits whole units and gives the remainder to the last leg", () => {
    expect(splitAmounts(41, [{ to: "sur", pct: 50 }, { to: "pampeana", pct: 50 }]).map((l) => l.amount)).toEqual([20, 21]);
  });
});

describe("topology engine", () => {
  it("nets a ring: only the net moves", () => {
    const result = applyNetting({ andes: 1000, sur: 1000, pampeana: 1000 }, ring, { feeCapBps: 0 });
    expect(result.moved).toBe(30);
    expect(result.avoided).toBe(220);
    expect(result.after).toEqual({ andes: 970, sur: 1020, pampeana: 1010 });
  });

  it("balances toward the mean within the caps", () => {
    const plans = planBalancer({ andes: 1200, sur: 900, pampeana: 900 }, mandates);
    expect(plans).toHaveLength(1);
    expect(plans[0]!.source).toBe("andes");
    expect(plans[0]!.total).toBe(200);
    expect(plans[0]!.transfers.map((t) => t.amount)).toEqual([100, 100]);
  });

  it("simulates a pool round", () => {
    const round = simulatePool({ a: 10, b: 10, c: 10 }, ["a", "b", "c"], 5, 1);
    expect(round.receiver).toBe("b");
    expect(round.after).toEqual({ a: 5, b: 20, c: 5 });
  });
});

describe("selectTopology", () => {
  const base = {
    balances: { andes: 1000, sur: 1000, pampeana: 1000 },
    mandateBalances: { andes: 1000, sur: 1000, pampeana: 1000 },
    mandates,
    feeCapBps: 20,
    companies,
  };

  it("nets a closed cycle first, and explains it", () => {
    const selection = selectTopology({ ...base, book: ring });
    expect(selection.steps[0]?.kind).toBe("netting");
    expect(selection.steps[0]?.onChain).toBe(true);
    expect(selection.narrative[0]).toContain("Detecté el anillo Andes→Sur→Pampeana→Andes: aplico netting");
  });

  it("rebalances with Capital when balances are uneven and there is no cycle", () => {
    const selection = selectTopology({ ...base, book: [], mandateBalances: { andes: 1200, sur: 900, pampeana: 900 } });
    expect(selection.steps.map((s) => s.kind)).toEqual(["balancer"]);
    expect(selection.steps[0]?.capital?.[0]?.source).toBe("andes");
  });

  it("nets and then rebalances when both apply", () => {
    const selection = selectTopology({ ...base, book: ring, mandateBalances: { andes: 1200, sur: 900, pampeana: 900 } });
    expect(selection.steps.map((s) => s.kind)).toEqual(["netting", "balancer"]);
  });

  it("does nothing on an even, acyclic network", () => {
    const selection = selectTopology({ ...base, book: [{ debtor: "andes", creditor: "sur", amount: 10 }] });
    expect(selection.steps).toHaveLength(0);
  });

  it("skips a cycle with two net debtors, which the demo builder cannot settle", () => {
    const twoDebtors = [
      { debtor: "andes", creditor: "sur", amount: 70 },
      { debtor: "sur", creditor: "pampeana", amount: 80 },
      { debtor: "pampeana", creditor: "andes", amount: 100 },
    ];
    const selection = selectTopology({ ...base, book: twoDebtors });
    expect(selection.steps.some((s) => s.kind === "netting")).toBe(false);
    expect(selection.narrative[0]).toContain("2 deudores netos");
  });

  it("follows an explicit split over the automatic choice", () => {
    const selection = selectTopology({ ...base, book: ring, instruction: "Distribuí 40 de Andes: 50% a Sur y el resto a Pampeana" });
    expect(selection.steps.map((s) => s.kind)).toEqual(["split"]);
    expect(selection.steps[0]?.after).toMatchObject({ andes: 960, sur: 1020, pampeana: 1020 });
  });

  it("blocks a split the mandate refuses", () => {
    const selection = selectTopology({ ...base, book: [], instruction: "Distribuí 600 de Andes a Sur" });
    expect(selection.steps[0]?.blocked).toContain("Tope por transacción");
    expect(selection.steps[0]?.moved).toBe(0);
  });

  it("explains its choice in English", () => {
    const selection = selectTopology({ ...base, book: ring, lang: "en" });
    expect(selection.narrative[0]).toContain("Found the ring Andes→Sur→Pampeana→Andes: applying netting");
    const checks = checkCapital(mandates[0], 600, [{ to: "sur", pct: 100 }], (id) => id, "en");
    expect(checks.find((c) => c.id === "perTx")?.label).toBe("Per-transaction cap");
  });

  it("keeps the pool as a simulation", () => {
    const selection = selectTopology({ ...base, book: [], instruction: "simulá el pool" });
    expect(selection.steps[0]?.kind).toBe("pool");
    expect(selection.steps[0]?.onChain).toBe(false);
  });
});
