// Gitignored runtime state for the local agent demo. It holds brewed devnet
// keys so the MCP server can sign. Do not point it at a funded mainnet wallet.

import { readFileSync, writeFileSync } from "node:fs";

import type { LiquidityOffer } from "./liquidity.js";
import type { Deployment } from "./protocol.js";
import type { AgentBook, Proposal } from "./agentBook.js";
import type { MandateTerms } from "./mandate.js";

export type StoredRef = { txHash: string; outputIndex: number };

export type StoredMandate = {
  id: string;
  ownerMnemonic: string[];
  agentMnemonic: string[];
  ownerHash: string;
  agentHash: string;
  code: string;
  hash: string;
  address: string;
  terms: JsonTerms;
};

export type JsonTerms = Omit<
  MandateTerms,
  | "maxAmountPerTx"
  | "maxAmountPerPeriod"
  | "periodLength"
  | "periodStart"
  | "spentInPeriod"
  | "expiry"
> & {
  maxAmountPerTx: string;
  maxAmountPerPeriod: string;
  periodLength: string;
  periodStart: string;
  spentInPeriod: string;
  expiry: string;
};

export type StoredObligation = {
  debtor: string;
  creditor: string;
  amount: string;
  due: string;
  txHash: string;
};

export type ChainEndpoint =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; url: string };

export type AgentState = {
  endpoint: ChainEndpoint;
  network: "preview" | "preprod";
  networkId: 0 | 1;
  /** Brewed or local test key. Never a mainnet wallet. */
  operatorMnemonic: string[];
  deployment: Deployment;
  settingsTx: string;
  mandates: StoredMandate[];
  obligations: StoredObligation[];
  proposals: Proposal[];
  offers: LiquidityOffer[];
  seeds: StoredRef[];
  fee: StoredRef;
  collateral: StoredRef;
};

export function termsToJson(terms: MandateTerms): JsonTerms {
  return {
    ...terms,
    maxAmountPerTx: terms.maxAmountPerTx.toString(),
    maxAmountPerPeriod: terms.maxAmountPerPeriod.toString(),
    periodLength: terms.periodLength.toString(),
    periodStart: terms.periodStart.toString(),
    spentInPeriod: terms.spentInPeriod.toString(),
    expiry: terms.expiry.toString(),
  };
}

export function termsFromJson(terms: JsonTerms): MandateTerms {
  return {
    ...terms,
    maxAmountPerTx: BigInt(terms.maxAmountPerTx),
    maxAmountPerPeriod: BigInt(terms.maxAmountPerPeriod),
    periodLength: BigInt(terms.periodLength),
    periodStart: BigInt(terms.periodStart),
    spentInPeriod: BigInt(terms.spentInPeriod),
    expiry: BigInt(terms.expiry),
  };
}

export function loadState(path: string): AgentState {
  return JSON.parse(readFileSync(path, "utf8")) as AgentState;
}

export function saveState(path: string, state: AgentState): void {
  writeFileSync(path, JSON.stringify(state, null, 2));
}

export function bookFromState(state: AgentState): AgentBook {
  return {
    obligations: state.obligations.map((item) => ({
      debtor: item.debtor,
      creditor: item.creditor,
      amount: Number(item.amount),
      due: item.due,
    })),
    offers: state.offers.map((offer) => ({ ...offer })),
    proposals: state.proposals.map((proposal) => ({ ...proposal })),
  };
}
