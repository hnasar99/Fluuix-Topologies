// Chain steps for a company mandate: the owner opens it, both agents authorize
// an obligation, and the net debtor's agent settles. Key-wallet settlement is
// unchanged.

import type { IFetcher, MeshWallet, TxBuilder, UTxO } from "@meshsdk/core";

import { freshUtxos, outputAt, planSettlement } from "./chain.js";
import {
  compileMandate,
  openMandateParts,
  registerMandateObligationParts,
  registerMandateStakeParts,
  settleMandateParts,
  type CompiledMandate,
  type MandateParty,
  type MandateTerms,
} from "./mandate.js";
import {
  quantityOf,
  submitParts,
  utxoRef,
  type Deployment,
} from "./protocol.js";

export type CompanyKeys = {
  id: string;
  owner: MeshWallet;
  agent: MeshWallet;
  ownerHash: string;
  agentHash: string;
};

export type OpenMandate = MandateParty & {
  id: string;
  compiled: CompiledMandate;
  ownerWallet: MeshWallet;
  agentWallet: MeshWallet;
};

const HOUR = 60 * 60 * 1000;

export type StoredRef = { txHash: string; outputIndex: number };

function skipRefs(refs: StoredRef[]) {
  return (utxo: { txHash: string; outputIndex: number }) =>
    !refs.some((ref) => ref.txHash === utxo.txHash && ref.outputIndex === utxo.outputIndex);
}

export function mandateTerms(input: {
  owner: string;
  agent: string;
  allowedScripts: string[];
  assetPolicy: string;
  assetName: string;
  expiry: bigint;
  /** Caps in base units of the asset. The default suits the mock token (no decimals). */
  maxAmountPerTx?: bigint;
  maxAmountPerPeriod?: bigint;
}): MandateTerms {
  return {
    owner: input.owner,
    agent: input.agent,
    canSettleNetting: true,
    maxAmountPerTx: input.maxAmountPerTx ?? 1_000_000n,
    maxAmountPerPeriod: input.maxAmountPerPeriod ?? 1_000_000n,
    periodLength: 0n,
    periodStart: 0n,
    spentInPeriod: 0n,
    allowedScripts: input.allowedScripts,
    expiry: input.expiry,
    revoked: false,
    assetPolicy: input.assetPolicy,
    assetName: input.assetName,
  };
}

export async function openCompanyMandate(input: {
  builder: TxBuilder;
  provider: IFetcher;
  operator: MeshWallet;
  deployment: Deployment;
  company: CompanyKeys;
  seed: UTxO;
  allowedScripts: string[];
  mockAmount: bigint;
  networkId: 0 | 1;
  expiry: bigint;
  avoid?: StoredRef[];
  maxAmountPerTx?: bigint;
  maxAmountPerPeriod?: bigint;
}): Promise<OpenMandate> {
  const compiled = compileMandate(utxoRef(input.seed), input.networkId);
  const terms = mandateTerms({
    owner: input.company.ownerHash,
    agent: input.company.agentHash,
    allowedScripts: input.allowedScripts,
    assetPolicy: input.deployment.mockPolicy,
    assetName: input.deployment.mockTokenName,
    expiry: input.expiry,
    maxAmountPerTx: input.maxAmountPerTx,
    maxAmountPerPeriod: input.maxAmountPerPeriod,
  });
  const txHash = await submitParts(
    input.builder,
    input.provider,
    openMandateParts({
      deployment: input.deployment,
      mandate: compiled,
      seed: input.seed,
      terms,
      mockAmount: input.mockAmount,
    }),
    input.operator,
    [input.operator, input.company.owner],
    skipRefs([utxoRef(input.seed), ...(input.avoid ?? [])]),
  );
  console.error(`mandate ${input.company.id} ${compiled.hash} ${txHash}`);
  const utxo = await outputAt(input.provider, txHash, compiled.address);
  return {
    id: input.company.id,
    ...compiled,
    compiled,
    utxo,
    agent: input.company.agentHash,
    terms,
    ownerWallet: input.company.owner,
    agentWallet: input.company.agent,
  };
}

export async function registerCompanyStake(input: {
  builder: TxBuilder;
  provider: IFetcher;
  operator: MeshWallet;
  mandate: CompiledMandate;
  avoid?: StoredRef[];
}): Promise<string> {
  const txHash = await submitParts(
    input.builder,
    input.provider,
    registerMandateStakeParts(input.mandate),
    input.operator,
    [input.operator],
    input.avoid && input.avoid.length > 0 ? skipRefs(input.avoid) : undefined,
  );
  console.error(`stake ${input.mandate.hash} ${txHash}`);
  return txHash;
}

export async function registerCompanyObligation(input: {
  builder: TxBuilder;
  provider: IFetcher;
  operator: MeshWallet;
  deployment: Deployment;
  settings: UTxO;
  debtor: OpenMandate;
  creditor: OpenMandate;
  amount: bigint;
  due: bigint;
  seed: UTxO;
  until?: number;
  avoid?: StoredRef[];
}): Promise<{ txHash: string; utxo: UTxO }> {
  // Yaci's slot forecast is short. A far upper bound fails translation.
  const until = input.until ?? Date.now() + 90_000;
  const txHash = await submitParts(
    input.builder,
    input.provider,
    registerMandateObligationParts({
      deployment: input.deployment,
      settings: input.settings,
      debtor: input.debtor,
      creditor: input.creditor,
      amount: input.amount,
      due: input.due,
      seed: input.seed,
      until,
    }),
    input.operator,
    [input.operator, input.debtor.agentWallet, input.creditor.agentWallet],
    skipRefs([utxoRef(input.seed), ...(input.avoid ?? [])]),
  );
  console.error(`obligation ${input.debtor.id}->${input.creditor.id} ${txHash}`);
  const utxo = await outputAt(input.provider, txHash, input.deployment.obligationAddress);
  return { txHash, utxo };
}

export async function settleCompanyBatch(input: {
  builder: TxBuilder;
  provider: IFetcher;
  operator: MeshWallet;
  deployment: Deployment;
  settings: UTxO;
  mandates: OpenMandate[];
  obligations: { debtor: string; creditor: string; amount: bigint; utxo: UTxO }[];
  feeUtxo: UTxO;
  collateralUtxo: UTxO;
  until?: number;
}): Promise<string> {
  const plan = planSettlement(input.obligations, input.deployment.feeCapBps);
  const debtor = input.mandates.find((mandate) => mandate.id === plan.debtorId);
  if (!debtor) throw new Error(`No mandate for the net debtor ${plan.debtorId}`);
  const unit = input.deployment.mockPolicy + input.deployment.mockTokenName;
  const live = await freshUtxos(input.provider, debtor.address);
  const utxo = live.find((item) => quantityOf(item, unit) > 0n && hasMandateNft(item, debtor.hash));
  if (!utxo) throw new Error(`${debtor.id} has no mandate output holding the mock token`);
  const hold = quantityOf(utxo, unit);
  const paid = plan.receipts.reduce((sum, item) => sum + item.amount, 0n);
  const addressOf = (id: string) => {
    const mandate = input.mandates.find((item) => item.id === id);
    if (!mandate) throw new Error(`No mandate for ${id}`);
    return mandate.address;
  };
  // Yaci's slot forecast is short. A far upper bound fails translation.
  const until = input.until ?? Date.now() + 90_000;
  if (until > Number(debtor.terms.expiry)) {
    throw new Error("The settlement window is past the mandate expiry");
  }
  const txHash = await submitParts(
    input.builder,
    input.provider,
    settleMandateParts({
      deployment: input.deployment,
      settings: input.settings,
      debtor: { ...debtor, utxo },
      obligations: input.obligations.map((item) => item.utxo),
      pay: paid,
      hold,
      lovelace: quantityOf(utxo, "lovelace"),
      receipts: plan.receipts.map((item) => ({ address: addressOf(item.id), amount: item.amount })),
      collateralUtxo: input.collateralUtxo,
      until,
    }),
    input.operator,
    [input.operator, debtor.agentWallet],
    undefined,
    {
      changeAddress: debtor.address,
      utxos: [input.feeUtxo],
      collateralReturn: false,
      topUpCollateral: false,
    },
  );
  console.error(`settle ${debtor.id} ${txHash}`);
  return txHash;
}

function hasMandateNft(utxo: UTxO, policy: string): boolean {
  return quantityOf(utxo, policy + "6d616e64617465") === 1n;
}
