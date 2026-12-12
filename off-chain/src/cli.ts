import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { hasBundledBlueprint } from "./contract.js";
import { deployNetwork, fund, mintMock, registerObligation, settleBatch, type Party } from "./chain.js";
import { DEMO_RING } from "./demoData.js";
import { DEMO_WALLETS } from "./demoWallets.js";
import { YaciProvider } from "@meshsdk/core";

import { loadEnv, openChain, topupOnDevnet, walletFrom } from "./node.js";
import { measureBatches } from "./measure.js";
import { FEE_CAP_BPS, MAX_PARTIES } from "./protocol.js";

//   npx tsx src/cli.ts
//   npx tsx src/cli.ts deploy
//   npx tsx src/cli.ts demo
//   npx tsx src/cli.ts settle

const DEPLOYMENT_PATHS = [
  resolve("deployment.json"),
  resolve("..", "frontend", "public", "deployment.json"),
];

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
  const { deployment, settingsTx } = await deployNetwork({
    builder,
    provider,
    operator: wallet,
    networkId: env.networkId,
  });
  const record = { deployment, settingsTx, obligations: [], wallets: [], prepared: false };
  writeDeployment(record);
  console.log("Deployed.");
  console.log(`  settings policy   ${deployment.settingsPolicy}`);
  console.log(`  obligation policy ${deployment.obligationPolicy}`);
  console.log(`  netting hash      ${deployment.nettingHash}`);
  console.log(`  mock policy       ${deployment.mockPolicy}`);
  console.log(`  settings tx       ${settingsTx}`);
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
  else if (command === "settle") await settle();
  else if (command === "measure") await measure();
  else printStatus();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
