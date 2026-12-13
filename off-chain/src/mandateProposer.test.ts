import { describe, expect, it } from "vitest";

import { amendedTerms, DAY, validateAmendment } from "./attention.js";
import type { MandateTerms } from "./mandate.js";
import { niceUp, proposalChange, proposeMandate, SYNTHETIC_FLOWS } from "./mandateProposer.js";

const records = [
  { id: "andes", hash: "a1".repeat(28) },
  { id: "sur", hash: "b2".repeat(28) },
  { id: "pampeana", hash: "c3".repeat(28) },
];
const NETTING = "fe".repeat(28);
const NOW = 1_800_000_000_000;
const known = records.map((r) => r.id);

describe("mandate creation agent", () => {
  it("niceUp rounds up to readable steps", () => {
    expect(niceUp(137.5)).toBe(150);
    expect(niceUp(87)).toBe(90);
    expect(niceUp(0)).toBe(10);
  });
  it("Andes: caps from its largest payment and busiest week, allowlist from who it pays", () => {
    const p = proposeMandate("andes", SYNTHETIC_FLOWS, known);
    expect(p.stats.largest).toBe(110);
    expect(p.perTx).toBe(150);
    expect(p.stats.busiestWeek).toBe(160);
    expect(p.perPeriod).toBe(250);
    expect(p.destinations).toEqual(["sur", "pampeana"]);
    expect(p.rationale.en.length).toBe(p.rationale.es.length);
  });
  it("is deterministic and only allowlists known mandates", () => {
    const flows = [...SYNTHETIC_FLOWS, { from: "pampeana", to: "litoral", amount: 500, day: 1 }];
    const a = proposeMandate("pampeana", flows, known);
    expect(a).toEqual(proposeMandate("pampeana", flows, known));
    expect(a.destinations).not.toContain("litoral");
    expect(a.rationale.en.join(" ")).toMatch(/Not allowlisted/);
  });
  it("ignores flows outside the 28-day window", () => {
    expect(proposeMandate("sur", [{ from: "sur", to: "andes", amount: 999, day: 40 }], known).stats.payments).toBe(0);
  });
  it("every proposal passes the public amendment policy", () => {
    const terms: MandateTerms = {
      owner: "aa".repeat(28), agent: "bb".repeat(28), canSettleNetting: true,
      maxAmountPerTx: 300n, maxAmountPerPeriod: 1500n, periodLength: BigInt(DAY), periodStart: 0n, spentInPeriod: 0n,
      allowedScripts: [NETTING], expiry: BigInt(NOW + 30 * DAY), revoked: false, assetPolicy: "ee".repeat(28), assetName: "4d4f434b",
    };
    for (const r of records) {
      const change = proposalChange(proposeMandate(r.id, SYNTHETIC_FLOWS, known), { mandates: records, nettingHash: NETTING, now: NOW });
      const next = amendedTerms(terms, change, NOW);
      expect(validateAmendment(terms, next, { allowedHashes: records.map((x) => x.hash), nettingHash: NETTING, selfHash: r.hash, now: NOW })).toEqual([]);
      expect(next.periodLength).toBe(BigInt(7 * DAY));
    }
  });
});
