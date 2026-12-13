// Chain-backed MCP actions. The server calls these when a demo state file is
// present. Without one, the tools stay on the synthetic book.

import { TxBuilder, type MeshWallet, type UTxO } from "@meshsdk/core";

import {
  openCompanyMandate,
  registerCompanyObligation,
  registerCompanyStake,
  settleCompanyBatch,
  type OpenMandate,
} from "./agentCycle.js";
import { markAccepted, proposeObligation, type Proposal } from "./agentBook.js";
import {
  bookFromState,
  loadState,
  saveState,
  termsFromJson,
  type AgentState,
  type StoredMandate,
  type StoredRef,
} from "./agentState.js";
import { freshUtxos, outputAt } from "./chain.js";
import { quantityOf, utxoRef, type Deployment } from "./protocol.js";
import { createProvider, resolveNetwork, walletFrom, type AppEnv, type ChainProvider } from "./node.js";

const MANDATE_NFT = "6d616e64617465";

export type ChainSession = {
  statePath: string;
  state: AgentState;
  provider: ChainProvider;
  builder: TxBuilder;
  operator: MeshWallet;
  deployment: Deployment;
  settings: UTxO;
  wallets: Map<string, MeshWallet>;
};

export async function openSession(statePath: string): Promise<ChainSession> {
  const state = loadState(statePath);
  const provider = createProvider(
    state.endpoint.kind === "yaci"
      ? { kind: "yaci", url: state.endpoint.url, adminUrl: state.endpoint.adminUrl }
      : {
          kind: "blockfrost",
          url: state.endpoint.url,
          projectId: process.env.BLOCKFROST_PROJECT_ID,
        },
  );
  const env: AppEnv = {
    network: state.network,
    networkId: state.networkId,
    provider:
      state.endpoint.kind === "yaci"
        ? { kind: "yaci", url: state.endpoint.url, adminUrl: state.endpoint.adminUrl }
        : { kind: "blockfrost", url: state.endpoint.url, projectId: process.env.BLOCKFROST_PROJECT_ID },
    mnemonic: state.operatorMnemonic,
  };
  const builder = new TxBuilder({
    network: await resolveNetwork(env, provider),
    provider,
    submitter: provider,
  });
  const operator = await walletFrom(provider, state.operatorMnemonic, state.networkId);
  const settings = await outputAt(provider, state.settingsTx, state.deployment.settingsAddress);
  return {
    statePath,
    state,
    provider,
    builder,
    operator,
    deployment: state.deployment,
    settings,
    wallets: new Map(),
  };
}

async function wallet(session: ChainSession, words: string[]): Promise<MeshWallet> {
  const key = words.join(" ");
  const cached = session.wallets.get(key);
  if (cached) return cached;
  const created = await walletFrom(session.provider, words, session.state.networkId);
  session.wallets.set(key, created);
  return created;
}

async function refUtxo(session: ChainSession, ref: StoredRef): Promise<UTxO> {
  const utxos = await session.provider.fetchUTxOs(ref.txHash);
  const hit = utxos.find((utxo) => utxoRef(utxo).outputIndex === ref.outputIndex);
  if (!hit) throw new Error(`No UTxO ${ref.txHash}#${ref.outputIndex}`);
  return hit;
}

async function asMandate(session: ChainSession, stored: StoredMandate): Promise<OpenMandate> {
  const utxos = await freshUtxos(session.provider, stored.address);
  const utxo = utxos.find((item) => quantityOf(item, stored.hash + MANDATE_NFT) === 1n);
  if (!utxo) throw new Error(`Mandate ${stored.id} has no NFT output`);
  const terms = termsFromJson(stored.terms);
  return {
    id: stored.id,
    code: stored.code,
    hash: stored.hash,
    address: stored.address,
    compiled: { code: stored.code, hash: stored.hash, address: stored.address, seed: { txHash: "", outputIndex: 0 } },
    utxo,
    agent: stored.agentHash,
    terms,
    ownerWallet: await wallet(session, stored.ownerMnemonic),
    agentWallet: await wallet(session, stored.agentMnemonic),
  };
}

function persist(session: ChainSession): void {
  saveState(session.statePath, session.state);
}

export async function chainPropose(
  session: ChainSession,
  input: { debtor: string; creditor: string; amount: number; due: string },
): Promise<Proposal> {
  const proposal = proposeObligation(bookFromState(session.state), input);
  session.state.proposals.push(proposal);
  persist(session);
  return proposal;
}

export async function chainAccept(session: ChainSession, proposalId: string): Promise<Proposal> {
  const proposal = session.state.proposals.find((item) => item.id === proposalId);
  if (!proposal) throw new Error(`No está la propuesta ${proposalId}.`);
  if (proposal.status === "accepted" && proposal.txHash) return proposal;
  const seedRef = session.state.seeds[0];
  if (!seedRef) throw new Error("No queda un UTxO semilla para registrar la obligación.");
  const debtor = session.state.mandates.find((item) => item.id === proposal.debtor);
  const creditor = session.state.mandates.find((item) => item.id === proposal.creditor);
  if (!debtor || !creditor) throw new Error("La propuesta nombra una empresa sin mandato.");
  persist(session);
  const registered = await registerCompanyObligation({
    builder: session.builder,
    provider: session.provider,
    operator: session.operator,
    deployment: session.deployment,
    settings: session.settings,
    debtor: await asMandate(session, debtor),
    creditor: await asMandate(session, creditor),
    amount: BigInt(proposal.amount),
    due: BigInt(proposal.due),
    seed: await refUtxo(session, seedRef),
    avoid: [...session.state.seeds, session.state.fee, session.state.collateral],
  });
  session.state.seeds.shift();
  const book = bookFromState(session.state);
  const accepted = markAccepted(book, proposalId, registered.txHash);
  session.state.proposals = book.proposals;
  session.state.obligations.push({
    debtor: proposal.debtor,
    creditor: proposal.creditor,
    amount: String(proposal.amount),
    due: proposal.due,
    txHash: registered.txHash,
  });
  persist(session);
  return accepted;
}

export async function chainSettle(session: ChainSession): Promise<string> {
  if (session.state.obligations.length === 0) throw new Error("No hay obligaciones abiertas.");
  const mandates = [];
  for (const stored of session.state.mandates) mandates.push(await asMandate(session, stored));
  const obligations = [];
  for (const item of session.state.obligations) {
    obligations.push({
      debtor: item.debtor,
      creditor: item.creditor,
      amount: BigInt(item.amount),
      utxo: await outputAt(session.provider, item.txHash, session.deployment.obligationAddress),
    });
  }
  const txHash = await settleCompanyBatch({
    builder: session.builder,
    provider: session.provider,
    operator: session.operator,
    deployment: session.deployment,
    settings: session.settings,
    mandates,
    obligations,
    feeUtxo: await refUtxo(session, session.state.fee),
    collateralUtxo: await refUtxo(session, session.state.collateral),
  });
  session.state.obligations = [];
  persist(session);
  return txHash;
}

export { openCompanyMandate, registerCompanyStake };
