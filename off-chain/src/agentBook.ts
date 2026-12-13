// What an agent is allowed to see. A company gets its own obligations, the
// batches it belongs to, and liquidity matches that name it. The rest of the
// book stays out of the answer.

import type { Obligation } from "./demoData.js";
import { COMPANIES, OBLIGATIONS } from "./demoData.js";
import {
  matchLiquidity,
  offersFromCash,
  type LiquidityMatch,
  type LiquidityOffer,
  type LiquiditySide,
} from "./liquidity.js";
import { findCycles, packBatches, positions } from "./radar.js";

export type Proposal = {
  id: string;
  debtor: string;
  creditor: string;
  amount: number;
  due: string;
  status: "proposed" | "accepted";
  txHash?: string;
};

export type AgentBook = {
  obligations: Obligation[];
  offers: LiquidityOffer[];
  proposals: Proposal[];
};

export function syntheticBook(): AgentBook {
  return {
    obligations: OBLIGATIONS.map((item) => ({ ...item })),
    offers: offersFromCash(COMPANIES),
    proposals: [],
  };
}

export function companyObligations(book: AgentBook, company: string): Obligation[] {
  return book.obligations.filter((item) => item.debtor === company || item.creditor === company);
}

export function getPosition(book: AgentBook, company: string) {
  const obligations = companyObligations(book, company);
  const row = positions(obligations).find((item) => item.id === company) ?? {
    id: company,
    receivable: 0,
    payable: 0,
    net: 0,
  };
  return {
    company,
    receivable: row.receivable,
    payable: row.payable,
    net: row.net,
    obligations,
    note: "Solo las obligaciones en las que esta empresa es parte.",
  };
}

export function listOpportunities(book: AgentBook, company: string) {
  // A batch includes every leg, including one the company is not party to.
  // Settlement needs that leg. The position query stays limited to its own.
  const batches = packBatches(book.obligations, 8, 12)
    .filter((batch) => batch.parties.includes(company))
    .map((batch, index) => ({
      id: `batch-${index + 1}`,
      parties: batch.parties,
      obligations: batch.obligations,
    }));
  const cycles = findCycles(book.obligations).filter((cycle) => cycle.includes(company));
  const matches: LiquidityMatch[] = matchLiquidity(book.offers).filter(
    (match) => match.lender === company || match.borrower === company,
  );
  return { company, batches, cycles, liquidity: matches };
}

export function proposeObligation(
  book: AgentBook,
  input: { debtor: string; creditor: string; amount: number; due: string },
): Proposal {
  if (input.debtor === input.creditor) throw new Error("Una obligación necesita dos empresas.");
  if (!Number.isInteger(input.amount) || input.amount <= 0) {
    throw new Error("El importe tiene que ser un entero positivo.");
  }
  const proposal: Proposal = {
    id: `prop-${book.proposals.length + 1}`,
    debtor: input.debtor,
    creditor: input.creditor,
    amount: input.amount,
    due: input.due,
    status: "proposed",
  };
  book.proposals.push(proposal);
  return proposal;
}

export function markAccepted(book: AgentBook, proposalId: string, txHash?: string): Proposal {
  const proposal = book.proposals.find((item) => item.id === proposalId);
  if (!proposal) throw new Error(`No está la propuesta ${proposalId}.`);
  if (proposal.status === "accepted") return proposal;
  proposal.status = "accepted";
  proposal.txHash = txHash;
  book.obligations.push({
    debtor: proposal.debtor,
    creditor: proposal.creditor,
    amount: proposal.amount,
    due: proposal.due,
  });
  return proposal;
}

export function publishLiquidity(
  book: AgentBook,
  input: { company: string; side: LiquiditySide; amount: number; termDays: number; rateBps: number },
): LiquidityOffer {
  if (!Number.isInteger(input.amount) || input.amount <= 0) {
    throw new Error("El importe tiene que ser un entero positivo.");
  }
  const offer: LiquidityOffer = {
    company: input.company,
    side: input.side,
    amount: input.amount,
    termDays: input.termDays,
    rateBps: input.rateBps,
  };
  const previous = book.offers.findIndex(
    (item) => item.company === input.company && item.side === input.side,
  );
  if (previous >= 0) book.offers[previous] = offer;
  else book.offers.push(offer);
  return offer;
}
