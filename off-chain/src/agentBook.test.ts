import { describe, expect, it } from "vitest";

import {
  getPosition,
  listOpportunities,
  markAccepted,
  proposeObligation,
  publishLiquidity,
  syntheticBook,
} from "./agentBook.js";

describe("agent book", () => {
  it("returns only the obligations the company is party to", () => {
    const book = syntheticBook();
    const position = getPosition(book, "andes");
    expect(position.net).toBeLessThan(0);
    expect(position.obligations.every((item) => item.debtor === "andes" || item.creditor === "andes")).toBe(
      true,
    );
    expect(position.obligations.some((item) => item.debtor === "cuyo")).toBe(false);
  });

  it("lists the ring and a liquidity match for a company in both", () => {
    const found = listOpportunities(syntheticBook(), "andes");
    expect(found.batches.length).toBeGreaterThan(0);
    expect(found.cycles.some((cycle) => cycle.includes("sur") && cycle.includes("pampeana"))).toBe(true);
    expect(found.liquidity.some((match) => match.lender === "andes")).toBe(true);
  });

  it("keeps a proposal open until the counterparty accepts it", () => {
    const book = syntheticBook();
    const before = book.obligations.length;
    const proposal = proposeObligation(book, {
      debtor: "litoral",
      creditor: "cuyo",
      amount: 10,
      due: "2026-12-20",
    });
    expect(proposal.status).toBe("proposed");
    expect(book.obligations).toHaveLength(before);
    const accepted = markAccepted(book, proposal.id, "abc");
    expect(accepted.status).toBe("accepted");
    expect(book.obligations.at(-1)).toMatchObject({ debtor: "litoral", creditor: "cuyo", amount: 10 });
  });

  it("replaces a company's earlier offer of the same side", () => {
    const book = syntheticBook();
    publishLiquidity(book, {
      company: "andes",
      side: "surplus",
      amount: 25,
      termDays: 10,
      rateBps: 500,
    });
    const offers = book.offers.filter((offer) => offer.company === "andes" && offer.side === "surplus");
    expect(offers).toEqual([
      { company: "andes", side: "surplus", amount: 25, termDays: 10, rateBps: 500 },
    ]);
  });
});
