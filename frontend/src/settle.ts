import { TxBuilder, YaciProvider, BlockfrostProvider, MeshWallet } from "@meshsdk/core";

import { planSettlement, settleBatch, type Party, type RegisteredObligation } from "../../off-chain/src/chain.js";
import { DEMO_WALLETS } from "../../off-chain/src/demoWallets.js";
import { openBlockfrost, outputAddress, type Deployment } from "../../off-chain/src/protocol.js";

type Prepared = {
  deployment: Deployment;
  settingsTx: string;
  obligations: { txHash: string; debtor: string; creditor: string; amount: string; due: string }[];
  wallets: { id: string; address: string }[];
};

export async function settlePrepared(record: Prepared): Promise<string> {
  const indexer = (import.meta.env.VITE_INDEXER_URL ?? "").trim();
  const admin = (import.meta.env.VITE_YACI_ADMIN_URL ?? "").trim() || "http://localhost:10000";
  const blockfrostUrl = (import.meta.env.VITE_BLOCKFROST_URL ?? "").trim();
  const projectId = (import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();
  const remote = Boolean(blockfrostUrl || (projectId && !indexer));
  const provider = remote
    ? blockfrostUrl
      ? openBlockfrost(blockfrostUrl, projectId || undefined)
      : new BlockfrostProvider(projectId)
    : new YaciProvider(indexer || "http://localhost:8080/api/v1/", admin);
  const network = remote ? "preprod" : await devnetNetwork(provider as YaciProvider);
  const builder = new TxBuilder({ network, provider, submitter: provider });

  const parties: Party[] = [];
  for (const row of record.wallets) {
    const spec = DEMO_WALLETS.find((item) => item.id === row.id);
    if (!spec) throw new Error(`Falta la billetera de prueba ${row.id}`);
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words: spec.words.split(" ") },
    });
    await wallet.init();
    parties.push({ id: row.id, wallet, address: await wallet.getChangeAddress() });
  }

  const settingsUtxos = await provider.fetchUTxOs(record.settingsTx);
  const settings = settingsUtxos.find((utxo) => outputAddress(utxo) === record.deployment.settingsAddress);
  if (!settings) throw new Error("No está el UTxO de Settings");

  const obligations: RegisteredObligation[] = [];
  for (const item of record.obligations) {
    const outputs = await provider.fetchUTxOs(item.txHash);
    const utxo = outputs.find((output) => outputAddress(output) === record.deployment.obligationAddress);
    if (!utxo) throw new Error("Una obligación ya se liquidó o no está en la red");
    obligations.push({
      txHash: item.txHash,
      utxo,
      debtor: item.debtor,
      creditor: item.creditor,
      amount: BigInt(item.amount),
      due: BigInt(item.due),
    });
  }

  const plan = planSettlement(
    obligations.map((item) => ({ debtor: item.debtor, creditor: item.creditor, amount: item.amount })),
    record.deployment.feeCapBps,
  );
  const debtor = parties.find((party) => party.id === plan.debtorId);
  if (!debtor) throw new Error("El lote no tiene al deudor neto");
  return settleBatch({
    builder,
    provider,
    payer: debtor.wallet,
    deployment: record.deployment,
    settings,
    obligations,
    parties,
  });
}

async function devnetNetwork(provider: YaciProvider) {
  const { customNetwork } = await import("@meshsdk/core");
  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // Yaci Store has no genesis document.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}
