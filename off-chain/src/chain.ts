// Deploy, register and settle. Takes wallets and a builder so it can run in
// Node or, for the demo button, in the browser. No filesystem.

import { output, YaciProvider, type IFetcher, type MeshWallet, type TxBuilder, type UTxO } from "@meshsdk/core";

import {
  compileScripts,
  confirmed,
  excludedRefs,
  holding,
  cancelObligationParts,
  isPureAda,
  keyCredential,
  launchNetworkParts,
  minReceipt,
  mintMockParts,
  outputAddress,
  pickSeed,
  quantityOf,
  registerNettingParts,
  registerObligationParts,
  settlementParts,
  buildAndSubmit,
  submitParts,
  utxoRef,
  waitForUtxos,
  type Built,
  type Deployment,
  type SettlementAsset,
  type TokenLeg,
} from "./protocol.js";

/** Context of a transaction chained after others that are not confirmed yet. */
export type ChainCtx = {
  /** Transactions built earlier in the same plan. */
  after: Built[];
  /** Live UTxOs of an address with the earlier transactions applied (spent removed, outputs added). */
  utxosAt: (address: string) => Promise<UTxO[]>;
  onBuilt?: (built: Built) => void;
  onSubmitted?: (built: Built) => void;
};

export type Party = {
  id: string;
  wallet: MeshWallet;
  address: string;
};

export type RegisteredObligation = {
  txHash: string;
  utxo: UTxO;
  debtor: string;
  creditor: string;
  amount: bigint;
  due: bigint;
};

export async function fund(provider: IFetcher, address: string, ada: string): Promise<void> {
  if (!(provider instanceof YaciProvider)) return;
  await provider.addressTopup(address, ada);
  await waitForUtxos(provider, address, 1);
}

export async function freshUtxos(provider: IFetcher, address: string): Promise<UTxO[]> {
  return waitForUtxos(provider, address, 1);
}

export async function sendLovelace(input: {
  builder: TxBuilder;
  provider: IFetcher;
  payer: MeshWallet;
  payments: { address: string; lovelace: bigint }[];
}): Promise<string> {
  return submitParts(
    input.builder,
    input.provider,
    input.payments.map((payment) =>
      output({ address: payment.address, value: { lovelace: payment.lovelace }, label: "fund" }),
    ),
    input.payer,
    [input.payer],
  );
}

/** A script transaction needs a second pure-ADA UTxO for collateral. */
export async function ensureCollateral(input: {
  builder: TxBuilder;
  provider: IFetcher;
  payer: MeshWallet;
  address: string;
}): Promise<void> {
  const utxos = await freshUtxos(input.provider, input.address);
  const pure = utxos.filter((utxo) => isPureAda(utxo) && quantityOf(utxo, "lovelace") >= 5_000_000n);
  if (pure.length >= 2) return;
  await sendLovelace({
    builder: input.builder,
    provider: input.provider,
    payer: input.payer,
    payments: [{ address: input.address, lovelace: 30_000_000n }],
  });
}

export async function deployNetwork(input: {
  builder: TxBuilder;
  provider: IFetcher;
  operator: MeshWallet;
  networkId: 0 | 1;
  feeCapBps?: number;
  maxParties?: number;
  /** An existing token to settle in, instead of the mock one. */
  settlementAsset?: SettlementAsset;
}): Promise<{ deployment: Deployment; settingsTx: string; nettingTx: string; settings: UTxO }> {
  const operatorAddress = await input.operator.getChangeAddress();
  const utxos = await freshUtxos(input.provider, operatorAddress);
  const seed = pickSeed(utxos);
  const operator = keyCredential(operatorAddress);
  const scripts = compileScripts(utxoRef(seed), operator, operatorAddress, input.networkId, {
    feeCapBps: input.feeCapBps,
    maxParties: input.maxParties,
    settlementAsset: input.settlementAsset,
  });
  const settingsTx = await submitParts(
    input.builder,
    input.provider,
    launchNetworkParts(scripts, seed, input.networkId),
    input.operator,
    [input.operator],
  );
  const settings = await outputAt(input.provider, settingsTx, scripts.deployment.settingsAddress);
  const registerTx = await submitParts(
    input.builder,
    input.provider,
    registerNettingParts(scripts.deployment),
    input.operator,
    [input.operator],
  );
  await confirmed(input.provider, registerTx);
  return { deployment: scripts.deployment, settingsTx, nettingTx: registerTx, settings };
}

export async function mintMock(input: {
  builder: TxBuilder;
  provider: IFetcher;
  operator: MeshWallet;
  deployment: Deployment;
  payments: { address: string; amount: bigint }[];
}): Promise<string> {
  return submitParts(
    input.builder,
    input.provider,
    mintMockParts(input.deployment, input.payments),
    input.operator,
    [input.operator],
  );
}

/**
 * Send units of the settlement asset from a wallet that already holds them
 * (the only way to fund a real token such as tUSDM; the mock one is minted).
 * Every payment carries a little tADA so the output is valid on its own.
 */
export async function distributeAsset(input: {
  builder: TxBuilder;
  provider: IFetcher;
  payer: MeshWallet;
  unit: string;
  payments: { address: string; amount: bigint; lovelace?: bigint }[];
}): Promise<string> {
  return submitParts(
    input.builder,
    input.provider,
    input.payments.map((payment) =>
      output({
        address: payment.address,
        value: { lovelace: payment.lovelace ?? 3_000_000n, [input.unit]: payment.amount },
        label: "distribute",
      }),
    ),
    input.payer,
    [input.payer],
  );
}

export async function registerObligation(input: {
  builder: TxBuilder;
  provider: IFetcher;
  operator: MeshWallet;
  deployment: Deployment;
  settings: UTxO;
  debtor: Party;
  creditor: Party;
  amount: bigint;
  due: bigint;
}): Promise<RegisteredObligation> {
  const operatorAddress = await input.operator.getChangeAddress();
  const seed = pickSeed(await freshUtxos(input.provider, operatorAddress));
  const txHash = await submitParts(
    input.builder,
    input.provider,
    registerObligationParts({
      deployment: input.deployment,
      settings: input.settings,
      debtor: keyCredential(input.debtor.address),
      creditor: keyCredential(input.creditor.address),
      amount: input.amount,
      due: input.due,
      seed,
    }),
    input.operator,
    [input.operator, input.debtor.wallet, input.creditor.wallet],
  );
  const utxo = await outputAt(input.provider, txHash, input.deployment.obligationAddress);
  return {
    txHash,
    utxo,
    debtor: input.debtor.id,
    creditor: input.creditor.id,
    amount: input.amount,
    due: input.due,
  };
}

export async function cancelObligation(input: {
  builder: TxBuilder;
  provider: IFetcher;
  payer: MeshWallet;
  deployment: Deployment;
  utxo: UTxO;
  parties: Party[];
}): Promise<string> {
  return submitParts(
    input.builder,
    input.provider,
    cancelObligationParts(
      input.deployment,
      input.utxo,
      keyCredential(input.parties[0]!.address),
      keyCredential(input.parties[1]!.address),
    ),
    input.payer,
    [input.payer, ...input.parties.map((party) => party.wallet)],
  );
}

export type SettlePlan = {
  debtorId: string;
  pay: bigint;
  receipts: { id: string; amount: bigint }[];
  fee: bigint;
};

/** Nets of a batch, in whole tokens. One negative position is the payer of the batch. */
export function planSettlement(
  items: { debtor: string; creditor: string; amount: bigint }[],
  feeCapBps: number,
): SettlePlan {
  const nets = new Map<string, bigint>();
  const add = (id: string, delta: bigint) => nets.set(id, (nets.get(id) ?? 0n) + delta);
  for (const item of items) {
    add(item.creditor, item.amount);
    add(item.debtor, -item.amount);
  }
  const debtors = [...nets.entries()].filter(([, net]) => net < 0n);
  if (debtors.length !== 1) {
    throw new Error("This demo settles a batch with a single net debtor.");
  }
  const pay = -debtors[0]![1];
  const receipts = [...nets.entries()]
    .filter(([, net]) => net > 0n)
    .map(([id, net]) => ({ id, amount: minReceipt(net, feeCapBps) }));
  const paid = receipts.reduce((sum, item) => sum + item.amount, 0n);
  return { debtorId: debtors[0]![0], pay, receipts, fee: pay - paid };
}

/** A batch whose every net is zero: nothing of the settlement asset has to move. */
export async function settleFlat(input: {
  builder: TxBuilder;
  provider: IFetcher;
  payer: MeshWallet;
  deployment: Deployment;
  settings: UTxO;
  obligations: UTxO[];
}): Promise<string> {
  return submitParts(
    input.builder,
    input.provider,
    settlementParts({
      deployment: input.deployment,
      settings: input.settings,
      obligations: input.obligations,
      debtors: [],
      legs: [],
      receipts: [],
    }),
    input.payer,
    [input.payer],
  );
}

export async function settleBatch(input: {
  builder: TxBuilder;
  provider: IFetcher;
  payer: MeshWallet;
  deployment: Deployment;
  settings: UTxO;
  obligations: RegisteredObligation[];
  parties: Party[];
}): Promise<string> {
  const prepared = await prepareSettle(input);
  return submitParts(input.builder, input.provider, prepared.parts, input.payer, prepared.signers, prepared.canSelect);
}

/** Settlement sent without waiting for a block, spending outputs of unconfirmed transactions. */
export async function settleBatchChained(input: {
  builder: TxBuilder;
  provider: IFetcher;
  payer: MeshWallet;
  deployment: Deployment;
  settings: UTxO;
  obligations: RegisteredObligation[];
  parties: Party[];
  chain: ChainCtx;
}): Promise<Built> {
  const prepared = await prepareSettle(input, input.chain);
  return buildAndSubmit(input.builder, prepared.parts, input.payer, prepared.signers, prepared.canSelect, undefined, input.chain.after, input.chain);
}

async function prepareSettle(
  input: {
    provider: IFetcher;
    payer: MeshWallet;
    deployment: Deployment;
    settings: UTxO;
    obligations: RegisteredObligation[];
    parties: Party[];
  },
  chain?: ChainCtx,
) {
  const plan = planSettlement(input.obligations, input.deployment.feeCapBps);
  const debtor = input.parties.find((party) => party.id === plan.debtorId);
  if (!debtor) throw new Error(`No wallet for debtor ${plan.debtorId}`);
  const unit = input.deployment.mockPolicy + input.deployment.mockTokenName;
  const utxos = chain ? await chain.utxosAt(debtor.address) : await freshUtxos(input.provider, debtor.address);
  const payment = holding(utxos, unit);
  if (!payment) throw new Error(`${debtor.id} holds none of the mock token`);
  const leg: TokenLeg = {
    utxo: payment,
    address: debtor.address,
    hold: quantityOf(payment, unit),
    pay: plan.pay,
    lovelace: quantityOf(payment, "lovelace"),
  };
  const addressOf = (id: string) => {
    const party = input.parties.find((item) => item.id === id);
    if (!party) throw new Error(`No wallet for ${id}`);
    return party.address;
  };
  const receipts = [
    ...plan.receipts.map((item) => ({ address: addressOf(item.id), amount: item.amount })),
    { address: input.deployment.operatorAddress, amount: plan.fee },
  ];
  return {
    parts: settlementParts({
      deployment: input.deployment,
      settings: input.settings,
      obligations: input.obligations.map((item) => item.utxo),
      debtors: [keyCredential(debtor.address)],
      legs: [leg],
      receipts,
    }),
    signers: [input.payer, debtor.wallet],
    canSelect: excludedRefs([payment]),
  };
}

export async function outputAt(provider: IFetcher, txHash: string, address: string): Promise<UTxO> {
  await confirmed(provider, txHash);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      const hit = utxos.find((utxo) => outputAddress(utxo) === address);
      if (hit) return hit;
    } catch {
      // The indexer can 404 a transaction it has already shown once.
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`Transaction ${txHash} has no output at ${address}`);
}
