// Mandate-driven settlement in a real settlement asset (post-submission).
//
//   DEPLOYMENT_FILE=../frontend/public/preprod-tusdm.json npx tsx src/cli.ts agent-ring
//
// Opens one agent mandate per company (andes, sur, pampeana), each funded with
// the settlement asset from the deployer's own wallet (a real token cannot be
// minted), registers the 10 / 8 / 7 ring between the mandates with the
// agents' signatures, and settles it with the net debtor's agent under its
// mandate. The agents' keys are brewed here and kept in .tusdm-run/ (gitignored):
// they only ever sign inside the mandate and hold nothing.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { MeshWallet, resolvePaymentKeyHash, type UTxO } from "@meshsdk/core";

import {
  openCompanyMandate,
  registerCompanyObligation,
  registerCompanyStake,
  settleCompanyBatch,
  type CompanyKeys,
  type OpenMandate,
} from "./agentCycle.js";
import { loadMandate } from "./capital.js";
import { ensureCollateral, outputAt, sendLovelace } from "./chain.js";
import { DEMO_RING, ringInBaseUnits } from "./demoData.js";
import { DEMO_WALLETS } from "./demoWallets.js";
import { loadEnv, openChain, walletFrom, type ChainProvider } from "./node.js";
import {
  formatUnits,
  isPureAda,
  quantityOf,
  settlementDecimals,
  settlementTicker,
  settlementUnit,
  toBaseUnits,
  utxoRef,
  type Deployment,
} from "./protocol.js";

const IDS = ["andes", "sur", "pampeana"] as const;
const MANDATE_FUNDING_UNITS = 50;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function outputsOf(provider: ChainProvider, txHash: string): Promise<UTxO[]> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return utxos;
    } catch {
      // The indexer answers 404 until the block is indexed.
    }
    await sleep(2000);
  }
  throw new Error("Transaction " + txHash + " has no indexed outputs");
}

function takeAmount(utxos: UTxO[], lovelace: bigint): UTxO {
  const index = utxos.findIndex((utxo) => isPureAda(utxo) && quantityOf(utxo, "lovelace") === lovelace);
  if (index < 0) throw new Error("No pure output of " + lovelace + " lovelace");
  return utxos.splice(index, 1)[0]!;
}

const refOf = (utxo: UTxO) => {
  const ref = utxoRef(utxo);
  return { txHash: ref.txHash, outputIndex: ref.outputIndex };
};

/** Agent keys: brewed once, kept in .tusdm-run/agents.json (mode 600, gitignored), reused on a re-run. */
async function agentWords(path: string): Promise<Record<string, string[]>> {
  if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
  const words: Record<string, string[]> = {};
  for (const id of IDS) {
    const brewed = MeshWallet.brew();
    words[id] = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(words), { mode: 0o600 });
  return words;
}

/** Progress, so a failed run resumes where it stopped instead of opening the mandates twice. */
type RunState = { splitTx?: string; stakeTxs?: Record<string, string>; registered?: Record<string, string> };

const statePath = () => resolve(".tusdm-run", "state.json");
const loadState = (): RunState => (existsSync(statePath()) ? JSON.parse(readFileSync(statePath(), "utf8")) : {});
const saveState = (state: RunState) => {
  mkdirSync(dirname(statePath()), { recursive: true });
  writeFileSync(statePath(), JSON.stringify(state, null, 2));
};

export async function agentRing(): Promise<void> {
  const state = loadState();
  const file = process.env.DEPLOYMENT_FILE;
  if (!file) throw new Error("Set DEPLOYMENT_FILE to the deployment record written by deploy (for example ../frontend/public/preprod-tusdm.json).");
  const recordPath = resolve(file);
  const record = JSON.parse(readFileSync(recordPath, "utf8")) as {
    deployment: Deployment;
    settingsTx: string;
    [key: string]: unknown;
  };
  const deployment = record.deployment;
  const unit = settlementUnit(deployment);
  const decimals = settlementDecimals(deployment);
  const ticker = settlementTicker(deployment);
  if (deployment.mockScript) console.log("This deployment settles in its own mock token; the mandates will mint it.");

  const loaded = loadEnv();
  if (!loaded.ok) throw new Error("Missing configuration: " + loaded.missing.join(", "));
  const env = loaded.env;
  const { provider, builder, wallet } = await openChain(env);
  const operatorAddress = await wallet.getChangeAddress();
  const words = await agentWords(resolve(".tusdm-run", "agents.json"));

  const companies: CompanyKeys[] = [];
  for (const id of IDS) {
    const demo = DEMO_WALLETS.find((item) => item.id === id);
    if (!demo) throw new Error("No demo wallet for " + id);
    const owner = await walletFrom(provider, demo.words.trim().split(/\s+/), env.networkId);
    const agent = await walletFrom(provider, words[id]!, env.networkId);
    companies.push({
      id,
      owner,
      agent,
      ownerHash: resolvePaymentKeyHash(await owner.getChangeAddress()),
      agentHash: resolvePaymentKeyHash(await agent.getChangeAddress()),
    });
  }

  const holdingBefore = (await provider.fetchAddressUTxOs(operatorAddress)).reduce((sum, item) => sum + quantityOf(item, unit), 0n);
  console.log("Deployer " + ticker + " before: " + formatUnits(holdingBefore, decimals));

  await ensureCollateral({ builder, provider, payer: wallet, address: operatorAddress });
  const ada = (n: number) => BigInt(n) * 1_000_000n;
  const splitTx =
    state.splitTx ??
    (await sendLovelace({
      builder,
      provider,
      payer: wallet,
      payments: [12, 12, 12, 12, 12, 12, 20, 10].map((amount) => ({ address: operatorAddress, lovelace: ada(amount) })),
    }));
  state.splitTx = splitTx;
  saveState(state);
  console.log("split tx " + splitTx);
  const coins = await outputsOf(provider, splitTx);
  const mandateSeeds = [takeAmount(coins, ada(12)), takeAmount(coins, ada(12)), takeAmount(coins, ada(12))];
  const obligationSeeds = [takeAmount(coins, ada(12)), takeAmount(coins, ada(12)), takeAmount(coins, ada(12))];
  const feeUtxo = takeAmount(coins, ada(20));
  const collateralUtxo = takeAmount(coins, ada(10));
  const reserved = [...mandateSeeds, ...obligationSeeds, feeUtxo, collateralUtxo].map(refOf);

  const settingsUtxos = await provider.fetchUTxOs(record.settingsTx);
  const settings = settingsUtxos.find((utxo) => utxo.output.address === deployment.settingsAddress);
  if (!settings) throw new Error("Settings UTxO not found");

  const { compileMandate } = await import("./mandate.js");
  const compiled = mandateSeeds.map((seed) => compileMandate(utxoRef(seed), env.networkId));
  const expiry = BigInt(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const funding = toBaseUnits(MANDATE_FUNDING_UNITS, decimals);
  const caps = { maxAmountPerTx: toBaseUnits(25, decimals), maxAmountPerPeriod: toBaseUnits(50, decimals) };

  const opened: OpenMandate[] = [];
  const openTxs: string[] = [];
  const stakeTxs: string[] = [];
  state.stakeTxs ??= {};
  for (let index = 0; index < companies.length; index += 1) {
    const company = companies[index]!;
    const allowedScripts = [deployment.nettingHash, ...compiled.filter((_, other) => other !== index).map((item) => item.hash)];
    const existing = await provider.fetchAddressUTxOs(compiled[index]!.address);
    if (existing.some((item) => quantityOf(item, compiled[index]!.hash + "6d616e64617465") === 1n)) {
      const live = await loadMandate(provider, { id: company.id, hash: compiled[index]!.hash, address: compiled[index]!.address, code: compiled[index]!.code }, unit);
      console.log("mandate " + company.id + " is already open: " + compiled[index]!.hash);
      opened.push({
        id: company.id,
        ...compiled[index]!,
        compiled: compiled[index]!,
        utxo: live.utxo,
        agent: company.agentHash,
        terms: live.terms,
        ownerWallet: company.owner,
        agentWallet: company.agent,
      });
      openTxs.push(utxoRef(live.utxo).txHash);
      stakeTxs.push(state.stakeTxs[company.id] ?? "");
      continue;
    }
    const mandate = await openCompanyMandate({
      builder,
      provider,
      operator: wallet,
      deployment,
      company,
      seed: mandateSeeds[index]!,
      allowedScripts,
      mockAmount: funding,
      networkId: env.networkId,
      expiry,
      avoid: reserved,
      ...caps,
    });
    opened.push(mandate);
    openTxs.push(utxoRef(mandate.utxo).txHash);
    const stakeTx = await registerCompanyStake({ builder, provider, operator: wallet, mandate: mandate.compiled, avoid: reserved });
    state.stakeTxs[company.id] = stakeTx;
    saveState(state);
    stakeTxs.push(stakeTx);
  }

  const ring = ringInBaseUnits(DEMO_RING, decimals, 1_000_000);
  const registered: { debtor: string; creditor: string; amount: bigint; utxo: UTxO; txHash: string }[] = [];
  state.registered ??= {};
  for (let index = 0; index < ring.length; index += 1) {
    const item = ring[index]!;
    const debtor = opened.find((mandate) => mandate.id === item.debtor)!;
    const creditor = opened.find((mandate) => mandate.id === item.creditor)!;
    const key = item.debtor + ">" + item.creditor;
    if (state.registered[key]) {
      const utxo = await outputAt(provider, state.registered[key]!, deployment.obligationAddress);
      registered.push({ debtor: item.debtor, creditor: item.creditor, amount: BigInt(item.amount), utxo, txHash: state.registered[key]! });
      console.log("obligation " + key + " is already registered: " + state.registered[key]);
      continue;
    }
    const { txHash, utxo } = await registerCompanyObligation({
      builder,
      provider,
      operator: wallet,
      deployment,
      settings,
      debtor,
      creditor,
      amount: BigInt(item.amount),
      due: BigInt(Date.parse(item.due)),
      seed: obligationSeeds[index]!,
      avoid: reserved,
    });
    state.registered[key] = txHash;
    saveState(state);
    registered.push({ debtor: item.debtor, creditor: item.creditor, amount: BigInt(item.amount), utxo, txHash });
  }

  // The mandates now hold the new outputs; refresh each one's NFT output before the settlement.
  const fresh: OpenMandate[] = [];
  for (const mandate of opened) {
    const live = await provider.fetchAddressUTxOs(mandate.address);
    const nft = live.find((item) => quantityOf(item, mandate.hash + "6d616e64617465") === 1n);
    fresh.push({ ...mandate, utxo: nft ?? mandate.utxo });
  }
  const settleTx = await settleCompanyBatch({
    builder,
    provider,
    operator: wallet,
    deployment,
    settings,
    mandates: fresh,
    obligations: registered.map((item) => ({ debtor: item.debtor, creditor: item.creditor, amount: item.amount, utxo: item.utxo })),
    feeUtxo,
    collateralUtxo,
  });
  console.log("agent settle tx " + settleTx);

  const balances: Record<string, string> = {};
  for (const mandate of opened) {
    const live = await provider.fetchAddressUTxOs(mandate.address);
    balances[mandate.id] = formatUnits(live.reduce((sum, item) => sum + quantityOf(item, unit), 0n), decimals);
  }
  const holdingAfter = (await provider.fetchAddressUTxOs(operatorAddress)).reduce((sum, item) => sum + quantityOf(item, unit), 0n);
  console.log("Mandate " + ticker + " after: " + JSON.stringify(balances));
  console.log("Deployer " + ticker + " after: " + formatUnits(holdingAfter, decimals));

  writeFileSync(
    recordPath,
    JSON.stringify(
      {
        ...record,
        mandates: opened.map((mandate) => ({ id: mandate.id, hash: mandate.hash, address: mandate.address, code: mandate.code })),
        agentSplitTx: splitTx,
        mandateOpenTxs: openTxs,
        mandateStakeTxs: stakeTxs,
        agentObligations: registered.map((item) => ({ txHash: item.txHash, debtor: item.debtor, creditor: item.creditor, amount: item.amount.toString() })),
        agentSettleTx: settleTx,
        agentMandateBalances: balances,
      },
      null,
      2,
    ),
  );
  console.log("Wrote " + recordPath);
}
