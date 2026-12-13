// Off-chain surplus and deficit matching. The figures come from the synthetic
// Radar book. Nothing here moves funds.

import type { Company } from "./demoData.js";

export type LiquiditySide = "surplus" | "deficit";

export type LiquidityOffer = {
  company: string;
  side: LiquiditySide;
  /** Whole units of the mock token. */
  amount: number;
  termDays: number;
  /**
   * Basis points. A surplus offer is the lowest rate the lender accepts.
   * A deficit offer is the highest rate the borrower will pay.
   */
  rateBps: number;
};

export type LiquidityMatch = {
  lender: string;
  borrower: string;
  amount: number;
  termDays: number;
  rateBps: number;
};

/** Cash above this is surplus. Cash at or below the floor is a deficit. */
const RESERVE = 1_000_000;
const FLOOR = 500_000;

/**
 * A company with cash well above the reserve offers the excess at 4%.
 * A company at the floor asks for the gap and will pay up to 9%.
 */
export function offersFromCash(companies: Pick<Company, "id" | "cash">[]): LiquidityOffer[] {
  const offers: LiquidityOffer[] = [];
  for (const company of companies) {
    if (company.cash >= RESERVE * 2) {
      offers.push({
        company: company.id,
        side: "surplus",
        amount: company.cash - RESERVE,
        termDays: 30,
        rateBps: 400,
      });
    } else if (company.cash <= FLOOR) {
      offers.push({
        company: company.id,
        side: "deficit",
        amount: RESERVE - company.cash,
        termDays: 30,
        rateBps: 900,
      });
    }
  }
  return offers;
}

/**
 * Pair lenders and borrowers whose rates overlap. The rate of a match is the
 * lender's minimum. Each offer is used until its amount is gone.
 */
export function matchLiquidity(offers: LiquidityOffer[]): LiquidityMatch[] {
  const surplus = offers
    .filter((offer) => offer.side === "surplus")
    .slice()
    .sort((a, b) => a.rateBps - b.rateBps || a.company.localeCompare(b.company));
  const deficit = offers
    .filter((offer) => offer.side === "deficit")
    .slice()
    .sort((a, b) => b.rateBps - a.rateBps || a.company.localeCompare(b.company));
  const left = new Map(surplus.map((offer) => [offer.company, offer.amount]));
  const need = new Map(deficit.map((offer) => [offer.company, offer.amount]));
  const matches: LiquidityMatch[] = [];
  for (const borrower of deficit) {
    for (const lender of surplus) {
      if (lender.company === borrower.company) continue;
      if (lender.rateBps > borrower.rateBps) continue;
      const available = left.get(lender.company) ?? 0;
      const wanted = need.get(borrower.company) ?? 0;
      if (available <= 0 || wanted <= 0) continue;
      const amount = Math.min(available, wanted);
      matches.push({
        lender: lender.company,
        borrower: borrower.company,
        amount,
        termDays: Math.min(lender.termDays, borrower.termDays),
        rateBps: lender.rateBps,
      });
      left.set(lender.company, available - amount);
      need.set(borrower.company, wanted - amount);
      if ((need.get(borrower.company) ?? 0) <= 0) break;
    }
  }
  return matches;
}
