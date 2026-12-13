import { describe, expect, it } from "vitest";

import { DAY } from "./attention.js";
import type { MandateTerms } from "./mandate.js";
import { adaptAfterFailure, admissionOf, admitRound, netOutflows } from "./rounds.js";

const NETTING = "fe".repeat(28);
const NOW = 1_800_000_000_000;
const base: MandateTerms = {
  owner: "aa".repeat(28), agent: "bb".repeat(28), canSettleNetting: true,
  maxAmountPerTx: 300n, maxAmountPerPeriod: 1500n, periodLength: BigInt(DAY), periodStart: BigInt(NOW - 1000), spentInPeriod: 0n,
  allowedScripts: [NETTING], expiry: BigInt(NOW + 30 * DAY), revoked: false, assetPolicy: "ee".repeat(28), assetName: "4d4f434b",
};
const view = (id: string, over: Partial<MandateTerms> = {}) => ({ id, hash: id.padEnd(56, "0"), terms: { ...base, ...over }, hold: 1000n });
const ring = [
  { debtor: "andes", creditor: "sur", amount: 100 },
  { debtor: "sur", creditor: "pampeana", amount: 80 },
  { debtor: "pampeana", creditor: "andes", amount: 70 },
];
const ctx = { nettingHash: NETTING, now: NOW, closeAt: NOW + 10 * 60_000 };

describe("netOutflows", () => {
  it("100/80/70: Andes pays 30 net, Sur and Pampeana receive", () => expect(netOutflows(ring)).toEqual({ andes: 30, sur: -20, pampeana: -10 }));
});

describe("admission gate", () => {
  it("admits everyone when the mandates cover their net", () => {
    const plan = admitRound({ legs: ring, mandates: [view("andes"), view("sur"), view("pampeana")], ...ctx });
    expect(plan.excluded).toEqual([]);
    expect(plan.legs).toEqual(ring);
  });
  it("leaves out a company whose cap is under its net outflow and recomputes the round", () => {
    const plan = admitRound({ legs: ring, mandates: [view("andes", { maxAmountPerTx: 20n }), view("sur"), view("pampeana")], ...ctx });
    expect(plan.excluded).toEqual(["andes"]);
    expect(plan.legs).toEqual([{ debtor: "sur", creditor: "pampeana", amount: 80 }]);
    expect(plan.kept).toEqual([1]);
    const andes = plan.admissions.find((a) => a.company === "andes")!;
    expect(andes.rejections.map((r) => r.code)).toEqual(["OVER_PER_TX"]);
    expect(andes.rejections[0]!.proposal).toEqual({ maxPerTx: 30 });
  });
  it("a mandate that expires before the round closes is not admitted", () => {
    const a = admissionOf("sur", 10, view("sur", { expiry: BigInt(NOW + 2 * 60_000) }), ctx);
    expect(a.admitted).toBe(false);
    expect(a.rejections.map((r) => r.code)).toEqual(["MANDATE_EXPIRED"]);
  });
  it("revoked, netting not permitted, netting not allowlisted, period headroom", () => {
    expect(admissionOf("sur", 10, view("sur", { revoked: true }), ctx).rejections.map((r) => r.code)).toEqual(["MANDATE_REVOKED"]);
    expect(admissionOf("sur", 10, view("sur", { canSettleNetting: false }), ctx).rejections.map((r) => r.code)).toEqual(["NETTING_NOT_PERMITTED"]);
    expect(admissionOf("sur", 10, view("sur", { allowedScripts: [] }), ctx).rejections.map((r) => r.code)).toEqual(["NETTING_NOT_ALLOWLISTED"]);
    expect(admissionOf("sur", 50, view("sur", { spentInPeriod: 1480n }), ctx).rejections.map((r) => r.code)).toEqual(["OVER_PER_PERIOD"]);
  });
  it("a receiver (negative net) is not held by caps", () => expect(admissionOf("sur", -20, view("sur", { maxAmountPerTx: 1n, maxAmountPerPeriod: 1n }), ctx).admitted).toBe(true));
  it("a company without a mandate signs from its wallet and is admitted", () => expect(admissionOf("litoral", 50, undefined, ctx)).toMatchObject({ admitted: true, mandate: false }));
  it("excluding one company can push another out; the loop settles on a stable round", () => {
    // Without Andes, Sur pays 80 net, over its cap of 50.
    const plan = admitRound({ legs: ring, mandates: [view("andes", { revoked: true }), view("sur", { maxAmountPerTx: 50n }), view("pampeana")], ...ctx });
    expect(plan.excluded).toEqual(["andes", "sur"]);
    expect(plan.legs).toEqual([]);
  });
});

describe("adaptive planner", () => {
  it("settles the registered legs without the company whose leg failed", () => {
    const out = adaptAfterFailure(ring, ["h1", null, "h3"], [1]);
    expect(out.dropped).toEqual(["sur"]);
    expect(out.legs).toEqual([{ debtor: "pampeana", creditor: "andes", amount: 70 }]);
    expect(out.registered).toEqual(["h3"]);
  });
});
