import { describe, expect, it } from "vitest";

import { COMPANIES, DEMO_RING, OBLIGATIONS } from "./demoData.js";
import {
  capitalEfficiency,
  classifyTopology,
  findCycles,
  grossVolume,
  netLiquidity,
  nettingEfficiency,
  packBatches,
  paymentPlan,
  positions,
} from "./radar.js";

describe("radar", () => {
  it("loads a dozen synthetic companies", () => {
    expect(COMPANIES).toHaveLength(12);
  });

  it("nets the pitch triangle: gross 25, liquidity 3, efficiency 88%", () => {
    expect(grossVolume(DEMO_RING)).toBe(25_000_000);
    expect(netLiquidity(DEMO_RING)).toBe(3_000_000);
    expect(nettingEfficiency(DEMO_RING)).toBeCloseTo(0.88);
    expect(capitalEfficiency(DEMO_RING)).toBeCloseTo(25 / 3);
    const nets = Object.fromEntries(positions(DEMO_RING).map((row) => [row.id, row.net]));
    expect(nets.andes).toBe(-3_000_000);
    expect(nets.sur).toBe(2_000_000);
    expect(nets.pampeana).toBe(1_000_000);
  });

  it("prices the 0.2% fee hypothesis as an integer haircut", () => {
    const plan = paymentPlan(DEMO_RING, 20);
    expect(plan.fee).toBe(6_000);
    expect(plan.payments).toEqual([
      { from: "andes", to: "sur", amount: 1_996_000 },
      { from: "andes", to: "pampeana", amount: 998_000 },
    ]);
  });

  it("classifies the ring, a star, and the full book", () => {
    expect(classifyTopology(DEMO_RING)).toBe("ring");
    expect(
      classifyTopology([
        { debtor: "cuyo", creditor: "litoral", amount: 1, due: "2026-12-28" },
        { debtor: "norte", creditor: "litoral", amount: 1, due: "2026-12-28" },
        { debtor: "austral", creditor: "litoral", amount: 1, due: "2026-12-28" },
        { debtor: "litoral", creditor: "centro", amount: 1, due: "2026-12-28" },
      ]),
    ).toBe("star");
    expect(classifyTopology(OBLIGATIONS)).toBe("mesh");
  });

  it("finds the triangle and packs the book into batches", () => {
    const cycles = findCycles(DEMO_RING).map((cycle) => cycle.join(">"));
    expect(cycles).toContain("andes>sur>pampeana");
    expect(packBatches(DEMO_RING, 8, 12)).toHaveLength(1);
    const batches = packBatches(OBLIGATIONS, 8, 12);
    expect(batches.length).toBeGreaterThan(0);
    expect(batches[0]!.obligations.slice(0, 3)).toEqual(DEMO_RING);
    for (const batch of batches) {
      expect(batch.parties.length).toBeLessThanOrEqual(8);
      expect(batch.obligations.length).toBeLessThanOrEqual(12);
    }
  });
});
