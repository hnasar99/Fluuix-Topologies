import { describe, expect, it } from "vitest";

import { COMPANIES } from "./demoData.js";
import { matchLiquidity, offersFromCash, type LiquidityOffer } from "./liquidity.js";

describe("liquidity matching", () => {
  it("reads surplus and deficit from the synthetic cash balances", () => {
    const offers = offersFromCash(COMPANIES);
    const sides = Object.fromEntries(offers.map((offer) => [offer.company, offer.side]));
    expect(sides.andes).toBe("surplus");
    expect(sides.litoral).toBe("surplus");
    expect(sides.sur).toBe("deficit");
    expect(sides.cuyo).toBe("deficit");
    expect(sides.pampeana).toBeUndefined();
  });

  it("matches only when the borrower accepts the lender's rate", () => {
    const offers: LiquidityOffer[] = [
      { company: "andes", side: "surplus", amount: 100, termDays: 30, rateBps: 400 },
      { company: "sur", side: "deficit", amount: 40, termDays: 15, rateBps: 900 },
      { company: "cuyo", side: "deficit", amount: 80, termDays: 30, rateBps: 300 },
    ];
    const matches = matchLiquidity(offers);
    expect(matches).toEqual([
      { lender: "andes", borrower: "sur", amount: 40, termDays: 15, rateBps: 400 },
    ]);
  });

  it("splits one surplus across two borrowers", () => {
    const offers: LiquidityOffer[] = [
      { company: "andes", side: "surplus", amount: 50, termDays: 30, rateBps: 400 },
      { company: "sur", side: "deficit", amount: 30, termDays: 30, rateBps: 800 },
      { company: "cuyo", side: "deficit", amount: 30, termDays: 30, rateBps: 700 },
    ];
    const matches = matchLiquidity(offers);
    expect(matches.map((match) => [match.borrower, match.amount])).toEqual([
      ["sur", 30],
      ["cuyo", 20],
    ]);
  });
});
