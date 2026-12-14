import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { hasBundledBlueprint } from "./contract.js";
import {
  cancelObligation,
  deployNetwork,
  distributeAsset,
  ensureCollateral,
  fund,
  mintMock,
  registerObligation,
  sendLovelace,
  settleBatch,
  type Party,
  type RegisteredObligation,
} from "./chain.js";
import { DEMO_RING, ringInBaseUnits } from "./demoData.js";
import { DEMO_WALLETS } from "./demoWallets.js";
import { deserializeDatum, YaciProvider, type UTxO } from "@meshsdk/core";

import { loadEnv, openChain, settlementAssetFromEnv, topupOnDevnet, walletFrom } from "./node.js";
import { measureBatches } from "./measure.js";
import { agentRing } from "./agentRing.js";
import {
  FEE_CAP_BPS,
  formatUnits,
  keyCredential,
  MAX_PARTIES,
  quantityOf,
  settlementDecimals,
  settlementTicker,
  settlementUnit,
  settlesInMock,
  toBaseUnits,
  utxoRef,
} from "./protocol.js";

//   npx tsx src/cli.ts
//   npx tsx src/cli.ts deploy
//   npx tsx src/cli.ts demo
//   npx tsx src/cli.ts settle
//
// Settling in a real token instead of the mock one (post-submission):
//   SETTLEMENT_POLICY=<56 hex> SETTLEMENT_ASSET_NAME=<hex> SETTLEMENT_TICKER=tUSDM SETTLEMENT_DECIMALS=6 \
//   DEPLOYMENT_FILE=../frontend/public/preprod-tusdm.json npx tsx src/cli.ts deploy
// then the same variables with `pitch` (it sends the token from the deployer
// instead of minting) and `agent-ring`. DEPLOYMENT_FILE keeps the judged
// frontend/public/preprod.json out of it.

const DEPLOYMENT_PATHS = process.env.DEPLOYMENT_FILE
  ? [resolve(process.env.DEPLOYMENT_FILE)]
  : [resolve("deployment.json"), resolve("..", "frontend", "public", "deployment.json")];

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled. Run `just build` first.");
    return;
  }
  console.log("Blueprint bundled.");
  const env = loadEnv();
  if (env.ok) {
    console.log(`Network: ${env.env.network}`);
    console.log(`Connection: ${env.env.provider.kind}`);
    console.log("Commands: deploy | demo | settle");
  } else {
    console.log("Missing configuration (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

function requireEnv() {
  if (!hasBundledBlueprint()) throw new Error("No blueprint bundled. Run `just build` first.");
  const env = loadEnv();
  if (!env.ok) throw new Error(`Missing configuration: ${env.missing.join(", ")}. See .env.example.`);
  return env.env;
}

async function partyOf(
  provider: Parameters<typeof walletFrom>[0],
  networkId: 0 | 1,
  id: string,
): Promise<Party> {
  const spec = DEMO_WALLETS.find((item) => item.id === id);
  if (!spec) throw new Error(`No demo wallet for ${id}`);
  const wallet = await walletFrom(provider, spec.words.split(" "), networkId);
  return { id, wallet, address: await wallet.getChangeAddress() };
}

async function deploy(): Promise<void> {
  const env = requireEnv();
  const { provider, builder, wallet } = await openChain(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "20")) {
    await topupOnDevnet(provider, address, "8000");
    console.log("Funded the operator from the devnet faucet.");
  }
  await ensureCollateral({ builder, provider, payer: wallet, address });
  const { deployment, settingsTx, nettingTx, settings } = await deployNetwork({
    builder,
    provider,
    operator: wallet,
    networkId: env.networkId,
    settlementAsset: settlementAssetFromEnv(process.env),
  });
  const settingsRef = utxoRef(settings);
  const record = {
    deployment,
    settingsTx,
    nettingTx,
    settingsRef,
    obligations: [],
    wallets: [],
    prepared: false,
  };
  writeDeployment(record);
  console.log("Deployed.");
  console.log(`  settings policy   ${deployment.settingsPolicy}`);
  console.log(`  settings address  ${deployment.settingsAddress}`);
  console.log(`  settings utxo     ${settingsRef.txHash}#${settingsRef.outputIndex}`);
  console.log(`  obligation policy ${deployment.obligationPolicy}`);
  console.log(`  obligation address ${deployment.obligationAddress}`);
  console.log(`  netting hash      ${deployment.nettingHash}`);
  console.log(`  ${settlesInMock(deployment) ? "mock" : "settlement"} policy   ${deployment.mockPolicy}`);
  console.log(`  settlement unit   ${settlementUnit(deployment)} (${settlementTicker(deployment)})`);
  console.log(`  settings tx       ${settingsTx}`);
  console.log(`  netting tx        ${nettingTx}`);
}

/** The pitch triangle, in whole mock tokens: 10_000 / 8_000 / 7_000. */
const PITCH_RING = [
  { debtor: "andes", creditor: "sur", amount: 10_000n, due: "2026-12-20" },
  { debtor: "sur", creditor: "pampeana", amount: 8_000n, due: "2026-12-22" },
  { debtor: "pampeana", creditor: "andes", amount: 7_000n, due: "2026-12-18" },
] as const;

const COMPANY_ADA = 50_000_000n;
const COMPANY_MOCK = 100_000n;
/** A real settlement asset: each company gets 100 whole units, and the ring is 10 / 8 / 7. */
const COMPANY_REAL_UNITS = 100;

type OpenObligation = RegisteredObligation;

async function pitch(): Promise<void> {
  const env = requireEnv();
  const record = await readDeployment();
  const real = !settlesInMock(record.deployment);
  const decimals = settlementDecimals(record.deployment);
  const ticker = settlementTicker(record.deployment);
  const companyAsset = real ? toBaseUnits(COMPANY_REAL_UNITS, decimals) : COMPANY_MOCK;
  const ring: readonly { debtor: string; creditor: string; amount: bigint; due: string }[] = real
    ? ringInBaseUnits(DEMO_RING, decimals, 1_000_000).map((item) => ({
        debtor: item.debtor,
        creditor: item.creditor,
        amount: BigInt(item.amount),
        due: item.due,
      }))
    : PITCH_RING;
  const { provider, builder, wallet } = await openChain(env);
  const operatorAddress = await wallet.getChangeAddress();
  const ids = ["andes", "sur", "pampeana", "litoral", "cuyo"];
  const parties: Party[] = [];
  for (const id of ids) parties.push(await partyOf(provider, env.networkId, id));
  const byHash = new Map(parties.map((party) => [keyCredential(party.address).hash, party.id]));

  const unit = settlementUnit(record.deployment);
  const shortAda = [];
  const shortMock = [];
  for (const party of parties) {
    const held = await provider.fetchAddressUTxOs(party.address);
    const lovelace = held.reduce((sum, utxo) => sum + quantityOf(utxo, "lovelace"), 0n);
    const mock = held.reduce((sum, utxo) => sum + quantityOf(utxo, unit), 0n);
    if (lovelace < COMPANY_ADA) shortAda.push(party);
    if (mock < companyAsset) shortMock.push(party);
  }
  let fundTx = "";
  if (shortAda.length > 0) {
    console.log("Funding companies that still need tADA…");
    fundTx = await sendLovelace({
      builder,
      provider,
      payer: wallet,
      payments: shortAda.map((party) => ({ address: party.address, lovelace: COMPANY_ADA })),
    });
    console.log(`  fund tx ${fundTx}`);
  } else {
    console.log("The five companies already hold their tADA.");
  }
  let mintTx = "";
  let distributeTx = "";
  if (shortMock.length > 0 && real) {
    console.log(`Sending ${ticker} from the deployer…`);
    distributeTx = await distributeAsset({
      builder,
      provider,
      payer: wallet,
      unit,
      payments: shortMock.map((party) => ({ address: party.address, amount: companyAsset })),
    });
    console.log(`  distribute tx ${distributeTx}`);
  } else if (shortMock.length > 0) {
    console.log("Minting the mock token…");
    mintTx = await mintMock({
      builder,
      provider,
      operator: wallet,
      deployment: record.deployment,
      payments: shortMock.map((party) => ({ address: party.address, amount: companyAsset })),
    });
    console.log(`  mint tx ${mintTx}`);
  } else {
    console.log(`The five companies already hold ${real ? ticker : "the mock token"}.`);
  }

  await ensureCollateral({ builder, provider, payer: wallet, address: operatorAddress });
  const settingsUtxos = await provider.fetchUTxOs(record.settingsTx);
  const settings = settingsUtxos.find((utxo) => utxo.output.address === record.deployment.settingsAddress);
  if (!settings) throw new Error("Settings UTxO not found");

  const cancelTxs: string[] = [];
  let open = await openObligations(provider, record.deployment.obligationAddress, byHash);
  const ringOpen = open.filter((obligation) =>
    ring.some(
      (item) =>
        obligation.debtor === item.debtor && obligation.creditor === item.creditor && obligation.amount === item.amount,
    ),
  );
  if (record.settleTx && ringOpen.length === 0 && process.env.PITCH_AGAIN !== "1") {
    console.log(`The pitch ring is already settled: ${record.settleTx}`);
    console.log("Set PITCH_AGAIN=1 to register and settle another one.");
    const left = await lovelaceAt(provider, operatorAddress);
    console.log(`Deployer lovelace remaining: ${left}`);
    return;
  }
  for (const item of ring) {
    const matches = open.filter(
      (obligation) =>
        obligation.debtor === item.debtor && obligation.creditor === item.creditor && obligation.amount === item.amount,
    );
    for (const extra of matches.slice(1)) {
      console.log(`Cancelling duplicate ${item.debtor} → ${item.creditor} ${extra.txHash}…`);
      const debtor = parties.find((party) => party.id === item.debtor)!;
      const creditor = parties.find((party) => party.id === item.creditor)!;
      const txHash = await cancelObligation({
        builder,
        provider,
        payer: wallet,
        deployment: record.deployment,
        utxo: extra.utxo,
        parties: [debtor, creditor],
      });
      cancelTxs.push(txHash);
      console.log(`  cancel tx ${txHash}`);
      await waitUntilSpent(provider, record.deployment.obligationAddress, extra.txHash);
    }
  }

  open = await openObligations(provider, record.deployment.obligationAddress, byHash);
  const registered: OpenObligation[] = [];
  for (const item of ring) {
    const existing = open.find(
      (obligation) =>
        obligation.debtor === item.debtor && obligation.creditor === item.creditor && obligation.amount === item.amount,
    );
    if (existing) {
      console.log(`Already registered ${item.debtor} → ${item.creditor} ${existing.txHash}`);
      registered.push(existing);
      continue;
    }
    console.log(`Registering ${item.debtor} → ${item.creditor} ${item.amount}…`);
    const obligation = await registerObligation({
      builder,
      provider,
      operator: wallet,
      deployment: record.deployment,
      settings,
      debtor: parties.find((party) => party.id === item.debtor)!,
      creditor: parties.find((party) => party.id === item.creditor)!,
      amount: item.amount,
      due: BigInt(Date.parse(item.due)),
    });
    registered.push(obligation);
    console.log(`  register tx ${obligation.txHash}`);
  }

  console.log("Settling the ring…");
  const settleTx = await settleBatch({
    builder,
    provider,
    payer: wallet,
    deployment: record.deployment,
    settings,
    obligations: registered,
    parties,
  });
  console.log(`  settle tx ${settleTx}`);

  writeDeployment({
    ...record,
    fundTx,
    mintTx,
    ...(distributeTx ? { distributeTx } : {}),
    cancelTxs,
    settleTx,
    obligations: registered.map((item) => ({
      txHash: item.txHash,
      debtor: item.debtor,
      creditor: item.creditor,
      amount: item.amount.toString(),
      due: item.due.toString(),
    })),
    wallets: parties.map((party) => ({ id: party.id, address: party.address })),
    prepared: false,
  });

  const left = await lovelaceAt(provider, operatorAddress);
  console.log(`Deployer lovelace remaining: ${left}`);
  if (real) {
    const held = await provider.fetchAddressUTxOs(operatorAddress);
    const units = held.reduce((sum, utxo) => sum + quantityOf(utxo, unit), 0n);
    console.log(`Deployer ${ticker} remaining: ${formatUnits(units, decimals)}`);
  }
}

async function waitUntilSpent(
  provider: { fetchAddressUTxOs(address: string): Promise<UTxO[]> },
  address: string,
  txHash: string,
): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const utxos = await provider.fetchAddressUTxOs(address);
    if (!utxos.some((utxo) => utxoRef(utxo).txHash === txHash)) return;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`Obligation ${txHash} is still listed as unspent`);
}

async function openObligations(
  provider: { fetchAddressUTxOs(address: string): Promise<UTxO[]> },
  address: string,
  byHash: Map<string, string>,
): Promise<OpenObligation[]> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.map((utxo) => {
    const terms = obligationTerms(utxo);
    const debtor = byHash.get(terms.debtor);
    const creditor = byHash.get(terms.creditor);
    if (!debtor || !creditor) throw new Error("An open obligation names a party outside the demo wallets");
    return {
      txHash: utxoRef(utxo).txHash,
      utxo,
      debtor,
      creditor,
      amount: terms.amount,
      due: terms.due,
    };
  });
}

function obligationTerms(utxo: UTxO): { debtor: string; creditor: string; amount: bigint; due: bigint } {
  const raw = utxo.output?.plutusData;
  if (typeof raw !== "string") throw new Error("Obligation has no inline datum");
  const data = deserializeDatum(raw) as { fields?: { fields?: { bytes?: string }[]; int?: string | bigint }[] };
  const fields = data.fields ?? [];
  const debtor = fields[0]?.fields?.[0]?.bytes;
  const creditor = fields[1]?.fields?.[0]?.bytes;
  if (!debtor || !creditor) throw new Error("Obligation datum is not a pair of key credentials");
  return { debtor, creditor, amount: BigInt(fields[2]?.int ?? 0), due: BigInt(fields[4]?.int ?? 0) };
}

async function lovelaceAt(
  provider: { fetchAddressUTxOs(address: string): Promise<Parameters<typeof quantityOf>[0][]> },
  address: string,
): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce((sum, utxo) => sum + quantityOf(utxo, "lovelace"), 0n);
}

async function demo(): Promise<void> {
  const env = requireEnv();
  const { provider, builder, wallet } = await openChain(env);
  const operatorAddress = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, operatorAddress, "20")) {
    await topupOnDevnet(provider, operatorAddress, "8000");
    console.log("Funded the operator from the devnet faucet.");
  }

  const ids = ["andes", "sur", "pampeana", "litoral", "cuyo"];
  const parties: Party[] = [];
  for (const id of ids) {
    const party = await partyOf(provider, env.networkId, id);
    parties.push(party);
    if (await topupOnDevnet(provider, party.address, "20")) {
      await topupOnDevnet(provider, party.address, "200");
      console.log(`Funded ${id}.`);
    }
  }

  console.log("Deploying scripts…");
  const { deployment, settingsTx, settings } = await deployNetwork({
    builder,
    provider,
    operator: wallet,
    networkId: env.networkId,
    feeCapBps: FEE_CAP_BPS,
    maxParties: MAX_PARTIES,
  });

  const andes = parties.find((party) => party.id === "andes")!;
  console.log("Minting the mock token…");
  await mintMock({
    builder,
    provider,
    operator: wallet,
    deployment,
    payments: [{ address: andes.address, amount: 20_000_000n }],
  });

  const obligations = [];
  for (const item of DEMO_RING) {
    console.log(`Registering ${item.debtor} → ${item.creditor} ${item.amount}…`);
    const registered = await registerObligation({
      builder,
      provider,
      operator: wallet,
      deployment,
      settings,
      debtor: parties.find((party) => party.id === item.debtor)!,
      creditor: parties.find((party) => party.id === item.creditor)!,
      amount: BigInt(item.amount),
      due: BigInt(Date.parse(item.due)),
    });
    obligations.push({
      txHash: registered.txHash,
      debtor: registered.debtor,
      creditor: registered.creditor,
      amount: registered.amount.toString(),
      due: registered.due.toString(),
    });
  }

  writeDeployment({
    deployment,
    settingsTx,
    settingsRef: {
      txHash: settings.input?.txHash ?? "",
      outputIndex: settings.input?.outputIndex ?? 0,
    },
    obligations,
    wallets: parties.map((party) => ({ id: party.id, address: party.address })),
    prepared: true,
    label: "Demo: datos sintéticos, token mock",
  });
  console.log("Demo batch is registered. Open the Radar and press Liquidar lote.");
}

async function settle(): Promise<void> {
  const env = requireEnv();
  const record = await readDeployment();
  const { provider, builder, wallet } = await openChain(env);
  const parties: Party[] = [];
  for (const row of record.wallets as { id: string }[]) {
    parties.push(await partyOf(provider, env.networkId, row.id));
  }
  const settingsUtxos = await provider.fetchUTxOs(record.settingsTx as string);
  const settings = settingsUtxos.find((utxo) => utxo.output.address === record.deployment.settingsAddress);
  if (!settings) throw new Error("Settings UTxO not found");
  const obligations = [];
  for (const item of record.obligations as {
    txHash: string;
    debtor: string;
    creditor: string;
    amount: string;
    due: string;
  }[]) {
    const outputs = await provider.fetchUTxOs(item.txHash);
    const utxo = outputs.find((output) => output.output.address === record.deployment.obligationAddress);
    if (!utxo) throw new Error(`Obligation ${item.txHash} is gone`);
    obligations.push({
      txHash: item.txHash,
      utxo,
      debtor: item.debtor,
      creditor: item.creditor,
      amount: BigInt(item.amount),
      due: BigInt(item.due),
    });
  }
  const txHash = await settleBatch({
    builder,
    provider,
    payer: wallet,
    deployment: record.deployment,
    settings,
    obligations,
    parties,
  });
  console.log(`Settled. tx ${txHash}`);
}

function writeDeployment(record: unknown): void {
  const json = JSON.stringify(record, null, 2);
  for (const path of DEPLOYMENT_PATHS) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, json);
    console.log(`Wrote ${path}`);
  }
}

async function readDeployment(): Promise<{
  deployment: Parameters<typeof settleBatch>[0]["deployment"];
  settingsTx: string;
  settleTx?: string;
  obligations: unknown[];
  wallets: { id: string }[];
}> {
  const { readFileSync } = await import("node:fs");
  return JSON.parse(readFileSync(DEPLOYMENT_PATHS[0]!, "utf8"));
}

const command = process.argv[2];

async function measure(): Promise<void> {
  const env = requireEnv();
  const { provider, builder, wallet } = await openChain(env);
  if (!(provider instanceof YaciProvider)) {
    throw new Error("measure runs against a local devnet. Start one and set INDEXER_URL.");
  }
  const operator = { id: "operator", wallet, address: await wallet.getChangeAddress() };
  const rows = await measureBatches({ builder, provider, operator });
  console.log(JSON.stringify(rows, null, 2));
}

async function main(): Promise<void> {
  if (command === "deploy") await deploy();
  else if (command === "demo") await demo();
  else if (command === "pitch") await pitch();
  else if (command === "settle") await settle();
  else if (command === "measure") await measure();
  else if (command === "agent-ring") await agentRing();
  else printStatus();
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message.replace(/blockfrost[A-Za-z0-9]+/g, "blockfrost[redacted]"));
  process.exit(1);
});
