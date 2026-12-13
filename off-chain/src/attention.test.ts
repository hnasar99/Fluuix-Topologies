import { describe, expect, it } from "vitest";

import {
  amendedTerms,
  blockingLegs,
  classifyCapital,
  classifyError,
  classifyMove,
  classifySettle,
  coherent,
  DAY,
  diffTerms,
  onlyDiscard,
  proposalOf,
  REASONS,
  templateChange,
  validateAmendment,
  type ReasonCode,
} from "./attention.js";
import type { MandateTerms } from "./mandate.js";
import { parseRequest } from "./server/agentApi.js";

const NETTING = "fe".repeat(28);
const ANDES = "a1".repeat(28);
const SUR = "b2".repeat(28);
const PAMPA = "c3".repeat(28);
const NOW = 1_800_000_000_000;
const records = [
  { id: "andes", hash: ANDES },
  { id: "sur", hash: SUR },
  { id: "pampeana", hash: PAMPA },
];
const terms: MandateTerms = {
  owner: "aa".repeat(28),
  agent: "bb".repeat(28),
  canSettleNetting: true,
  maxAmountPerTx: 100n,
  maxAmountPerPeriod: 400n,
  periodLength: BigInt(DAY),
  periodStart: BigInt(NOW - 1000),
  spentInPeriod: 300n,
  allowedScripts: [NETTING, ANDES, SUR],
  expiry: BigInt(NOW + 30 * DAY),
  revoked: false,
  assetPolicy: "ee".repeat(28),
  assetName: "4d4f434b",
};
const attempt = (over: Partial<Parameters<typeof classifyCapital>[0]> = {}) =>
  classifyCapital({
    source: "pampeana",
    sourceHash: PAMPA,
    terms,
    hold: 1000n,
    total: 50,
    legs: [{ to: { kind: "mandate", id: "sur", hash: SUR }, pct: 100 }],
    now: NOW,
    ...over,
  });
const codes = (list: { code: ReasonCode }[]) => list.map((item) => item.code);

describe("reason table", () => {
  it("has unique codes, both languages and a resolution", () => {
    expect(new Set(REASONS.map((r) => r.code)).size).toBe(REASONS.length);
    for (const r of REASONS) {
      expect(r.en.label && r.es.label && r.en.fix && r.es.fix && r.en.explain && r.es.explain).toBeTruthy();
      expect(r.resolution.length).toBeGreaterThan(0);
    }
  });
});

describe("classifyCapital (pre-flight, same rules as agent_mandate)", () => {
  it("accepts a move inside every rule", () => expect(attempt()).toEqual([]));
  it("MANDATE_MISSING", () => expect(codes(attempt({ terms: undefined }))).toEqual(["MANDATE_MISSING"]));
  it("MANDATE_REVOKED proposes un-revoking", () => {
    const out = attempt({ terms: { ...terms, revoked: true } });
    expect(codes(out)).toEqual(["MANDATE_REVOKED"]);
    expect(out[0]!.proposal).toEqual({ revoked: false });
  });
  it("MANDATE_EXPIRED when the 5-minute window passes the expiry", () => {
    const out = attempt({ terms: { ...terms, expiry: BigInt(NOW + 60_000) } });
    expect(codes(out)).toEqual(["MANDATE_EXPIRED"]);
    expect(out[0]!.proposal!.expiry).toBeGreaterThan(NOW);
  });
  it("DEST_KEY_ADDRESS has no amendment", () => {
    const out = attempt({ legs: [{ to: { kind: "key", address: "addr_test1vq..." }, pct: 100 }] });
    expect(codes(out)).toEqual(["DEST_KEY_ADDRESS"]);
    expect(out[0]!.proposal).toBeUndefined();
    expect(onlyDiscard(out)).toBe(true);
  });
  it("DEST_NOT_ALLOWLISTED proposes adding a known mandate, never an unknown script", () => {
    const known = attempt({ terms: { ...terms, allowedScripts: [NETTING, ANDES] } });
    expect(codes(known)).toEqual(["DEST_NOT_ALLOWLISTED"]);
    expect(known[0]!.proposal).toEqual({ addScripts: [SUR] });
    const unknown = attempt({ legs: [{ to: { kind: "script", hash: "dd".repeat(28) }, pct: 100 }] });
    expect(codes(unknown)).toEqual(["DEST_NOT_ALLOWLISTED"]);
    expect(unknown[0]!.proposal).toBeUndefined();
    expect(onlyDiscard(unknown)).toBe(true);
  });
  it("DEST_SELF", () => expect(codes(attempt({ legs: [{ to: { kind: "mandate", id: "pampeana", hash: PAMPA }, pct: 100 }] }))).toEqual(["DEST_SELF"]));
  it("OVER_PER_TX proposes a rounded cap", () => {
    const out = attempt({ total: 95, terms: { ...terms, maxAmountPerTx: 80n, spentInPeriod: 0n } });
    expect(codes(out)).toEqual(["OVER_PER_TX"]);
    expect(out[0]!.proposal).toEqual({ maxPerTx: 100 });
  });
  it("OVER_PER_PERIOD counts spent_in_period, and resets after the period rolls", () => {
    expect(codes(attempt({ total: 100 + 1 - 1, terms: { ...terms, spentInPeriod: 350n } }))).toEqual(["OVER_PER_PERIOD"]);
    expect(attempt({ total: 100, terms: { ...terms, spentInPeriod: 350n, periodStart: BigInt(NOW - DAY - 1) } })).toEqual([]);
    expect(attempt({ total: 100, terms: { ...terms, spentInPeriod: 350n, periodLength: 0n } }).map((r) => r.code)).toEqual(["OVER_PER_PERIOD"]);
  });
  it("INSUFFICIENT_BALANCE", () => expect(codes(attempt({ hold: 10n }))).toEqual(["INSUFFICIENT_BALANCE"]));
  it("INVALID_AMOUNT", () => expect(codes(attempt({ total: 0 }))).toEqual(["INVALID_AMOUNT"]));
  it("INVALID_SPLIT", () => expect(codes(attempt({ legs: [{ to: { kind: "mandate", id: "sur", hash: SUR }, pct: 60 }] }))).toEqual(["INVALID_SPLIT"]));
  it("DEMO_POLICY_LIMIT", () => expect(codes(attempt({ total: 700, hold: 5000n, terms: { ...terms, maxAmountPerTx: 1000n, maxAmountPerPeriod: 5000n } }))).toEqual(["DEMO_POLICY_LIMIT"]));
});

describe("classifySettle", () => {
  it("NETTING_NOT_PERMITTED unless the owner signs", () => {
    expect(codes(classifySettle({ ...terms, canSettleNetting: false }, NETTING, NOW))).toEqual(["NETTING_NOT_PERMITTED"]);
    expect(classifySettle({ ...terms, canSettleNetting: false }, NETTING, NOW, true)).toEqual([]);
  });
  it("NETTING_NOT_ALLOWLISTED", () => expect(codes(classifySettle({ ...terms, allowedScripts: [ANDES] }, NETTING, NOW))).toEqual(["NETTING_NOT_ALLOWLISTED"]));
  it("revoked and expired", () =>
    expect(codes(classifySettle({ ...terms, revoked: true, expiry: BigInt(NOW) }, NETTING, NOW))).toEqual(["MANDATE_REVOKED", "MANDATE_EXPIRED"]));
});

describe("classifyError (submit and API errors)", () => {
  const cases: [string, ReasonCode][] = [
    ["MissingRequiredSigners", "MISSING_SIGNATURE"],
    ["OutsideValidityInterval", "VALIDITY_WINDOW"],
    ["busy: both txs wanted to spend UTxO", "CONTENTION"],
    ["BadInputsUTxO", "CONTENTION"],
    ["rate_limited", "RATE_LIMITED"],
    ["daily_cap", "DAILY_CAP"],
    ["signing_disabled", "SIGNING_DISABLED"],
    ["The demo API moves at most 500 mock per action", "DEMO_POLICY_LIMIT"],
    ["The mandate of sur has no NFT output", "NFT_VIOLATION"],
    ["PlutusFailure: script evaluation failed", "SCRIPT_REJECTED"],
  ];
  for (const [message, code] of cases) it(message + " -> " + code, () => expect(classifyError(message)).toBe(code));
  it("a known pre-flight reason wins", () => expect(classifyError("script failed", [{ code: "OVER_PER_TX", detail: "" }])).toBe("OVER_PER_TX"));
  it("every on-chain-only code is documented", () => {
    for (const code of ["TERMS_TAMPERED", "COUNTER_MISMATCH", "VALUE_NOT_CONSERVED", "REGISTER_MOVES_FUNDS"] as ReasonCode[]) expect(REASONS.some((r) => r.code === code && !r.preflight)).toBe(true);
  });
});

describe("classifyMove", () => {
  const live = records.map((r) => ({ ...r, terms: { ...terms, spentInPeriod: 0n, allowedScripts: [NETTING, ...records.filter((x) => x.id !== r.id).map((x) => x.hash)] }, hold: 1000n }));
  it("over-cap from Pampeana (150 > 100)", () => expect(codes(classifyMove(live, records, { source: "pampeana", total: 150, split: [{ to: "sur", pct: 100 }] }, NOW))).toEqual(["OVER_PER_TX"]));
  it("key and unknown script targets", () => {
    expect(codes(classifyMove(live, records, { source: "andes", total: 10, split: [{ to: "key:addr_test1qz", pct: 100 }] }, NOW))).toEqual(["DEST_KEY_ADDRESS"]);
    expect(codes(classifyMove(live, records, { source: "andes", total: 10, split: [{ to: "script:" + "dd".repeat(28), pct: 100 }] }, NOW))).toEqual(["DEST_NOT_ALLOWLISTED"]);
  });
});

describe("amendments", () => {
  const policy = { allowedHashes: [ANDES, SUR, PAMPA], nettingHash: NETTING, selfHash: PAMPA, now: NOW };
  it("raises a cap and keeps everything else", () => {
    const next = amendedTerms(terms, { maxPerTx: 200 }, NOW);
    expect(next.maxAmountPerTx).toBe(200n);
    expect({ ...next, maxAmountPerTx: terms.maxAmountPerTx }).toEqual(terms);
    expect(validateAmendment(terms, next, policy)).toEqual([]);
  });
  it("coherent keeps per-period >= per-tx", () => {
    const next = amendedTerms(terms, coherent(terms, { maxPerTx: 500 }), NOW);
    expect(next.maxAmountPerPeriod).toBe(500n);
  });
  it("adds and removes destinations; changing the period restarts the counter", () => {
    const next = amendedTerms(terms, { addScripts: [PAMPA], removeScripts: [ANDES], periodLength: 7 * DAY }, NOW);
    expect(next.allowedScripts).toEqual([NETTING, SUR, PAMPA]);
    expect(next.spentInPeriod).toBe(0n);
    expect(next.periodStart).toBe(BigInt(NOW));
  });
  it("refuses keys, unknown scripts, self, dropping netting, bad bounds", () => {
    const bad = (change: Parameters<typeof amendedTerms>[1]) => validateAmendment(terms, amendedTerms(terms, change, NOW), policy);
    expect(bad({ addScripts: ["dd".repeat(28)] }).join()).toMatch(/only the demo mandate/);
    expect(bad({ addScripts: [PAMPA] }).join()).toMatch(/itself/);
    expect(bad({ removeScripts: [NETTING] }).join()).toMatch(/netting/);
    expect(bad({ maxPerTx: 0 }).join()).toMatch(/per-tx/);
    expect(bad({ maxPerTx: 2_000_000 }).join()).toMatch(/per-tx/);
    expect(bad({ maxPerPeriod: 50 }).join()).toMatch(/at least the per-tx/);
    expect(bad({ periodLength: 12345 }).join()).toMatch(/period/);
    expect(bad({ expiry: NOW + 1000 }).join()).toMatch(/1 hour/);
    expect(bad({ expiry: NOW + 500 * DAY }).join()).toMatch(/400 days/);
    expect(validateAmendment(terms, { ...terms, owner: "11".repeat(28) }, policy).join()).toMatch(/owner/);
    expect(validateAmendment(terms, { ...terms, allowedScripts: [NETTING, "nothex"] }, policy).join()).toMatch(/script hashes/);
  });
  it("diffTerms lists only what changes", () => {
    const next = amendedTerms(terms, { maxPerTx: 200 }, NOW);
    expect(diffTerms(terms, next)).toEqual([{ field: "max_amount_per_tx", from: "100", to: "200" }]);
  });
  it("proposalOf merges amendable reasons", () => {
    expect(proposalOf([{ code: "OVER_PER_TX", detail: "", proposal: { maxPerTx: 150 } }, { code: "MANDATE_REVOKED", detail: "", proposal: { revoked: false } }, { code: "DEST_KEY_ADDRESS", detail: "" }])).toEqual({ maxPerTx: 150, revoked: false });
    expect(proposalOf([{ code: "DEST_KEY_ADDRESS", detail: "" }])).toBeUndefined();
  });
  it("a round is on hold while one leg is blocked", () => {
    expect(blockingLegs({ legs: [{ label: "netting", rejections: [] }, { label: "balancer", rejections: [{ code: "OVER_PER_TX", detail: "" }] }] }).map((l) => l.label)).toEqual(["balancer"]);
  });
});

describe("templates", () => {
  const ctx = { self: "pampeana", mandates: records, nettingHash: NETTING, now: NOW, currentExpiry: BigInt(NOW + 10 * DAY) };
  it("every template passes the public policy", () => {
    for (const id of ["supplier", "intragroup", "thirdparty", "defaults"] as const) {
      const next = amendedTerms(terms, templateChange(id, {}, ctx), NOW);
      expect(validateAmendment(terms, next, { allowedHashes: [ANDES, SUR, PAMPA], nettingHash: NETTING, selfHash: PAMPA, now: NOW })).toEqual([]);
    }
  });
  it("third-party agent: one destination, small caps", () => {
    const change = templateChange("thirdparty", {}, ctx);
    expect(change.allowedScripts).toEqual([NETTING, ANDES]);
    expect(change.maxPerTx).toBe(50);
  });
  it("defaults restore Pampeana's tight cap and never shorten the demo expiry", () => {
    const change = templateChange("defaults", {}, ctx);
    expect(change.maxPerTx).toBe(100);
    expect(change.expiry).toBe(Date.parse("2027-01-31T23:59:00Z"));
    expect(change.revoked).toBe(false);
  });
  it("parameters override defaults", () => expect(templateChange("supplier", { perTx: 120, destinations: ["sur"] }, ctx).allowedScripts).toEqual([NETTING, SUR]));
});

describe("API: amend requests", () => {
  it("accepts a cap change and a template", () => {
    expect(parseRequest({ action: "amend", mandate: "pampeana", change: { maxPerTx: 200 } }, 500)).toEqual({ action: "amend", mandate: "pampeana", change: { maxPerTx: 200 } });
    expect(parseRequest({ action: "amend", mandate: "sur", template: "supplier", params: { perTx: 120 } }, 500)).toMatchObject({ action: "amend", template: "supplier" });
  });
  it("refuses key addresses, unknown mandates and empty changes", () => {
    expect(() => parseRequest({ action: "amend", mandate: "pampeana", change: { addScripts: ["addr_test1qz"] } }, 500)).toThrow(/script hashes only/);
    expect(() => parseRequest({ action: "amend", mandate: "litoral", change: { maxPerTx: 1 } }, 500)).toThrow(/mandate/);
    expect(() => parseRequest({ action: "amend", mandate: "sur", change: {} }, 500)).toThrow(/nothing/);
    expect(() => parseRequest({ action: "amend", mandate: "sur", template: "x" }, 500)).toThrow(/template/);
  });
});
