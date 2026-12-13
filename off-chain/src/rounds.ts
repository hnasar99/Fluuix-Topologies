// Rounds that mandates do not interrupt. Browser-safe.
//
// 1. Pre-flight: before a netting round is proposed or run, every company
//    whose mandate authorizes its part of the round is simulated against the
//    live datum (caps, period headroom, allowlist of the netting script,
//    can_settle_netting, expiry, revoked).
// 2. Admission gate: a company joins the round only if its mandate covers its
//    net outflow and expires after the round closes. Otherwise it is left out
//    of this round, the netting is recomputed without it, and an attention
//    item "amend the mandate to join the round" is created.
// 3. Adaptive planner: if a leg still fails when the round runs, the round is
//    settled without that company; only the failing leg goes to the queue.
// The gate is the agent's policy, checked off chain against on-chain datums;
// agent_mandate enforces the same limits on chain for mandate-signed legs.

import { classifySettle, DAY, periodState, WINDOW_MS, type LiveMandateView, type Rejection } from "./attention.js";

export type RoundLeg = { debtor: string; creditor: string; amount: number };

export type Admission = { company: string; netOut: number; mandate: boolean; admitted: boolean; rejections: Rejection[] };

export type RoundPlan = {
  /** Legs that stay in the round, in the original order. */
  legs: RoundLeg[];
  /** Index of each kept leg in the original list. */
  kept: number[];
  admissions: Admission[];
  excluded: string[];
};

/** What each company pays net in the round (positive) or receives (negative). */
export function netOutflows(legs: RoundLeg[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const leg of legs) {
    out[leg.debtor] = (out[leg.debtor] ?? 0) + leg.amount;
    out[leg.creditor] = (out[leg.creditor] ?? 0) - leg.amount;
  }
  return out;
}

/** Simulates one company's part of the round against its mandate datum. */
export function admissionOf(company: string, netOut: number, mandate: LiveMandateView | undefined, ctx: { nettingHash: string; now: number; closeAt: number }): Admission {
  if (!mandate) return { company, netOut, mandate: false, admitted: true, rejections: [] };
  const terms = mandate.terms;
  const rejections = classifySettle(terms, ctx.nettingHash, ctx.now).filter((item) => item.code !== "MANDATE_EXPIRED");
  if (BigInt(Math.max(ctx.closeAt, ctx.now + WINDOW_MS)) > terms.expiry) {
    rejections.push({ code: "MANDATE_EXPIRED", detail: "expires " + new Date(Number(terms.expiry)).toISOString() + " before the round closes", proposal: { expiry: ctx.closeAt + 30 * DAY } });
  }
  if (netOut > 0) {
    if (BigInt(netOut) > terms.maxAmountPerTx) rejections.push({ code: "OVER_PER_TX", detail: "net " + netOut + " > " + terms.maxAmountPerTx, proposal: { maxPerTx: netOut } });
    const period = periodState(terms, ctx.now);
    if (BigInt(netOut) > period.left) rejections.push({ code: "OVER_PER_PERIOD", detail: "net " + netOut + " > " + period.left + " left", proposal: { maxPerPeriod: Number(period.already) + netOut } });
  }
  return { company, netOut, mandate: true, admitted: rejections.length === 0, rejections };
}

/**
 * Admission gate with recomputation: excluding a company changes everyone
 * else's net, so the check repeats until the round is stable.
 */
export function admitRound(input: { legs: RoundLeg[]; mandates: LiveMandateView[]; nettingHash: string; now: number; closeAt: number }): RoundPlan {
  const excluded: string[] = [];
  const ctx = { nettingHash: input.nettingHash, now: input.now, closeAt: input.closeAt };
  let admissions: Admission[] = [];
  for (let guard = 0; guard < 10; guard++) {
    const kept = input.legs.map((leg, index) => ({ leg, index })).filter((item) => !excluded.includes(item.leg.debtor) && !excluded.includes(item.leg.creditor));
    const net = netOutflows(kept.map((item) => item.leg));
    const companies = [...new Set(input.legs.flatMap((leg) => [leg.debtor, leg.creditor]))];
    admissions = companies.map((company) => {
      if (excluded.includes(company)) {
        const first = admissions.find((item) => item.company === company);
        return first ?? { company, netOut: 0, mandate: true, admitted: false, rejections: [] };
      }
      return admissionOf(company, net[company] ?? 0, input.mandates.find((m) => m.id === company), ctx);
    });
    const refused = admissions.filter((item) => !item.admitted && !excluded.includes(item.company));
    if (!refused.length) {
      return { legs: kept.map((item) => item.leg), kept: kept.map((item) => item.index), admissions, excluded };
    }
    excluded.push(...refused.map((item) => item.company));
  }
  return { legs: [], kept: [], admissions, excluded };
}

/** After a leg fails at execution: settle what is registered, without the failing company. */
export function adaptAfterFailure(legs: RoundLeg[], registered: (string | null)[], failed: number[]): { legs: RoundLeg[]; registered: string[]; dropped: string[]; kept: number[] } {
  const dropped = [...new Set(failed.map((index) => legs[index]!.debtor))];
  const kept = legs
    .map((leg, index) => ({ leg, index, hash: registered[index] }))
    .filter((item) => item.hash && !failed.includes(item.index) && !dropped.includes(item.leg.debtor) && !dropped.includes(item.leg.creditor));
  return { legs: kept.map((item) => item.leg), registered: kept.map((item) => item.hash!), dropped, kept: kept.map((item) => item.index) };
}
