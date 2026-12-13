// Three company agents, one MCP server, one devnet settlement.
// Deterministic: no model call. Each company proposes or accepts through the
// server, then the net debtor's agent settles under its mandate.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { MeshWallet, resolvePaymentKeyHash, TxBuilder, YaciProvider, type UTxO } from "@meshsdk/core";

import { openCompanyMandate, registerCompanyStake, type CompanyKeys } from "./agentCycle.js";
import { termsToJson, saveState, type AgentState, type StoredRef } from "./agentState.js";
import { deployNetwork, fund, sendLovelace } from "./chain.js";
import { DEMO_WALLETS } from "./demoWallets.js";
import { offersFromCash } from "./liquidity.js";
import { compileMandate } from "./mandate.js";
import { loadEnv, openChain, resolveNetwork, walletFrom, type AppEnv, type ChainProvider } from "./node.js";
import { isPureAda, quantityOf, utxoRef, type Deployment } from "./protocol.js";
import { COMPANIES } from "./demoData.js";
import { McpClient } from "./mcpClient.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const statePath = resolve(repoRoot, "agents/.demo-state.json");
const indexerUrl = "http://localhost:8080/api/v1/";
const adminUrl = "http://localhost:10000";

type Pair = CompanyKeys & { ownerWords: string[]; agentWords: string[] };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function brewWallet(provider: ChainProvider, networkId: 0 | 1): Promise<{ wallet: MeshWallet; words: string[]; hash: string }> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const hash = resolvePaymentKeyHash(await wallet.getChangeAddress());
  return { wallet, words, hash };
}

async function walletFromWords(provider: ChainProvider, networkId: 0 | 1, words: string): Promise<{ wallet: MeshWallet; hash: string }> {
  const wallet = await walletFrom(provider, words.trim().split(/\s+/), networkId);
  return { wallet, hash: resolvePaymentKeyHash(await wallet.getChangeAddress()) };
}

async function ready(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}blocks/latest`, { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function waitForDevnet(): Promise<void> {
  if (await ready(indexerUrl)) return;
  console.log("Starting a Yaci devnet for the agent demo.");
  const child = spawn("setsid", ["yaci-devkit", "up", "--enable-yaci-store"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (await ready(indexerUrl)) {
      const faucet = await fetch(`${adminUrl}/local-cluster/api/addresses/topup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          address: "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t",
          adaAmount: 2,
        }),
      }).catch(() => null);
      if (faucet?.ok) return;
    }
    await sleep(3000);
  }
  throw new Error("The devnet did not become ready. Install yaci-devkit or start one with `just -f devnet/Justfile dev`.");
}

async function outputsOf(provider: ChainProvider, txHash: string): Promise<UTxO[]> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return utxos;
    } catch {
      // The indexer can lag a block behind confirmed().
    }
    await sleep(1000);
  }
  throw new Error(`Transaction ${txHash} has no indexed outputs`);
}

function takeAmount(utxos: UTxO[], lovelace: bigint): UTxO {
  const index = utxos.findIndex((utxo) => isPureAda(utxo) && quantityOf(utxo, "lovelace") === lovelace);
  if (index < 0) throw new Error(`No pure output of ${lovelace} lovelace`);
  return utxos.splice(index, 1)[0]!;
}

function refOf(utxo: UTxO): StoredRef {
  const ref = utxoRef(utxo);
  return { txHash: ref.txHash, outputIndex: ref.outputIndex };
}

async function prepare(input: {
  provider: ChainProvider;
  builder: TxBuilder;
  operator: MeshWallet;
  operatorWords: string[];
  network: "preview" | "preprod";
  networkId: 0 | 1;
  endpoint: AgentState["endpoint"];
  deployment: Deployment;
  settingsTx: string;
  companies: Pair[];
  mockAmount: bigint;
}): Promise<void> {
  const operatorAddress = await input.operator.getChangeAddress();
  const ada = (n: number) => BigInt(n) * 1_000_000n;
  const split = await sendLovelace({
    builder: input.builder,
    provider: input.provider,
    payer: input.operator,
    payments: [12, 12, 12, 12, 12, 12, 20, 10].map((amount) => ({
      address: operatorAddress,
      lovelace: ada(amount),
    })),
  });
  const coins = await outputsOf(input.provider, split);
  const mandateSeeds = [takeAmount(coins, ada(12)), takeAmount(coins, ada(12)), takeAmount(coins, ada(12))];
  const obligationSeeds = [takeAmount(coins, ada(12)), takeAmount(coins, ada(12)), takeAmount(coins, ada(12))];
  const fee = takeAmount(coins, ada(20));
  const collateral = takeAmount(coins, ada(10));

  const compiled = mandateSeeds.map((seed) => compileMandate(utxoRef(seed), input.networkId));
  const expiry = BigInt(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const reserved = [...mandateSeeds, ...obligationSeeds, fee, collateral].map(refOf);
  const opened = [];
  for (let index = 0; index < input.companies.length; index += 1) {
    const company = input.companies[index]!;
    const allowedScripts = [
      input.deployment.nettingHash,
      ...compiled.filter((_, other) => other !== index).map((item) => item.hash),
    ];
    opened.push(
      await openCompanyMandate({
        builder: input.builder,
        provider: input.provider,
        operator: input.operator,
        deployment: input.deployment,
        company,
        seed: mandateSeeds[index]!,
        allowedScripts,
        mockAmount: input.mockAmount,
        networkId: input.networkId,
        expiry,
        avoid: reserved,
      }),
    );
    await registerCompanyStake({
      builder: input.builder,
      provider: input.provider,
      operator: input.operator,
      mandate: opened[index]!.compiled,
      avoid: reserved,
    });
  }

  const ids = new Set(input.companies.map((company) => company.id));
  mkdirSync(dirname(statePath), { recursive: true });
  const state: AgentState = {
    endpoint: input.endpoint,
    network: input.network,
    networkId: input.networkId,
    operatorMnemonic: input.operatorWords,
    deployment: input.deployment,
    settingsTx: input.settingsTx,
    mandates: opened.map((mandate, index) => ({
      id: mandate.id,
      ownerMnemonic: input.companies[index]!.ownerWords,
      agentMnemonic: input.companies[index]!.agentWords,
      ownerHash: input.companies[index]!.ownerHash,
      agentHash: input.companies[index]!.agentHash,
      code: mandate.code,
      hash: mandate.hash,
      address: mandate.address,
      terms: termsToJson(mandate.terms),
    })),
    obligations: [],
    proposals: [],
    offers: offersFromCash(COMPANIES).filter((offer) => ids.has(offer.company)),
    seeds: obligationSeeds.map(refOf),
    fee: refOf(fee),
    collateral: refOf(collateral),
  };
  saveState(statePath, state);
  for (const mandate of state.mandates) {
    console.log(`${mandate.id} mandate ${mandate.hash}`);
    console.log(`${mandate.id} address ${mandate.address}`);
  }
}

async function talk(ring: { debtor: string; creditor: string; amount: number; due: string }[]): Promise<string> {
  const tsx = resolve(repoRoot, "off-chain/node_modules/tsx/dist/cli.mjs");
  const child: ChildProcess = spawn(process.execPath, [tsx, resolve(repoRoot, "agents/mcp-server/src/main.ts")], {
    cwd: resolve(repoRoot, "off-chain"),
    env: { ...process.env, TOPOLOGIES_STATE: statePath },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const client = new McpClient(child);
  await client.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "demo-agent", version: "0.1.0" },
  });
  client.notify("notifications/initialized");
  const names = ["andes", "sur", "pampeana"];
  for (const company of names) {
    const position = await client.tool("get_position", { company });
    console.log(`${company} position ${JSON.stringify(position)}`);
  }
  for (const leg of ring) {
    const proposal = (await client.tool("propose_obligation", leg)) as { id: string };
    console.log(`propose ${leg.debtor}->${leg.creditor} ${proposal.id}`);
    const accepted = (await client.tool("accept_obligation", { proposalId: proposal.id })) as { txHash?: string };
    console.log(`accept ${proposal.id} ${accepted.txHash ?? ""}`);
  }
  await client.tool("publish_liquidity", {
    company: "andes",
    side: "surplus",
    amount: 50_000,
    termDays: 30,
    rateBps: 400,
  });
  for (const company of names) {
    const position = await client.tool("get_position", { company });
    const opportunities = await client.tool("list_opportunities", { company });
    console.log(`${company} net ${JSON.stringify(position)}`);
    console.log(`${company} opportunities ${JSON.stringify(opportunities)}`);
  }
  const settled = (await client.tool("settle_batch", { company: "andes" })) as { txHash: string };
  child.kill();
  return settled.txHash;
}

async function runDevnet(): Promise<void> {
  await waitForDevnet();
  const provider = new YaciProvider(indexerUrl, adminUrl);
  const operatorBrew = await brewWallet(provider, 0);
  const operatorAddress = await operatorBrew.wallet.getChangeAddress();
  await fund(provider, operatorAddress, "40");
  await fund(provider, operatorAddress, "4000");
  const companies: Pair[] = [];
  for (const id of ["andes", "sur", "pampeana"]) {
    const owner = await brewWallet(provider, 0);
    const agent = await brewWallet(provider, 0);
    companies.push({
      id,
      owner: owner.wallet,
      agent: agent.wallet,
      ownerHash: owner.hash,
      agentHash: agent.hash,
      ownerWords: owner.words,
      agentWords: agent.words,
    });
  }
  const env: AppEnv = {
    network: "preview",
    networkId: 0,
    provider: { kind: "yaci", url: indexerUrl, adminUrl },
    mnemonic: operatorBrew.words,
  };
  const builder = new TxBuilder({
    network: await resolveNetwork(env, provider),
    provider,
    submitter: provider,
  });
  const deployed = await deployNetwork({
    builder,
    provider,
    operator: operatorBrew.wallet,
    networkId: 0,
    feeCapBps: 20,
    maxParties: 8,
  });
  console.log(`settings ${deployed.settingsTx}`);
  console.log(`netting ${deployed.nettingTx}`);
  const due = String(Date.now() + 10 * 24 * 60 * 60 * 1000);
  await prepare({
    provider,
    builder,
    operator: operatorBrew.wallet,
    operatorWords: operatorBrew.words,
    network: "preview",
    networkId: 0,
    endpoint: { kind: "yaci", url: indexerUrl, adminUrl },
    deployment: deployed.deployment,
    settingsTx: deployed.settingsTx,
    companies,
    mockAmount: 100_000n,
  });
  const txHash = await talk([
    { debtor: "andes", creditor: "sur", amount: 10_000, due },
    { debtor: "sur", creditor: "pampeana", amount: 8_000, due },
    { debtor: "pampeana", creditor: "andes", amount: 7_000, due },
  ]);
  console.log(`settlement ${txHash}`);
}

async function runPreprod(): Promise<void> {
  const loaded = loadEnv([
    resolve(repoRoot, ".env"),
    resolve(repoRoot, "off-chain/.env.local"),
    resolve(repoRoot, "off-chain/.env"),
  ]);
  if (!loaded.ok || loaded.env.provider.kind !== "blockfrost" || loaded.env.network !== "preprod") {
    console.log("off-chain/.env.local no está, o no apunta a preprod. El ciclo de agentes en preprod no se ejecutó.");
    return;
  }
  const record = JSON.parse(readFileSync(resolve(repoRoot, "frontend/public/preprod.json"), "utf8")) as {
    deployment: Deployment;
    settingsTx: string;
  };
  const { provider, builder, wallet } = await openChain(loaded.env);
  const companies: Pair[] = [];
  for (const id of ["andes", "sur", "pampeana"]) {
    const demo = DEMO_WALLETS.find((item) => item.id === id);
    if (!demo) throw new Error(`No demo wallet for ${id}`);
    const owner = await walletFromWords(provider, 0, demo.words);
    const agent = await brewWallet(provider, 0);
    companies.push({
      id,
      owner: owner.wallet,
      agent: agent.wallet,
      ownerHash: owner.hash,
      agentHash: agent.hash,
      ownerWords: demo.words.trim().split(/\s+/),
      agentWords: agent.words,
    });
  }
  const due = String(Date.now() + 10 * 24 * 60 * 60 * 1000);
  await prepare({
    provider,
    builder,
    operator: wallet,
    operatorWords: loaded.env.mnemonic,
    network: "preprod",
    networkId: 0,
    endpoint: { kind: "blockfrost", url: loaded.env.provider.url },
    deployment: record.deployment,
    settingsTx: record.settingsTx,
    companies,
    mockAmount: 1_000n,
  });
  const txHash = await talk([
    { debtor: "andes", creditor: "sur", amount: 100, due },
    { debtor: "sur", creditor: "pampeana", amount: 80, due },
    { debtor: "pampeana", creditor: "andes", amount: 70, due },
  ]);
  const link = (hash: string) => `https://preprod.cardanoscan.io/transaction/${hash}`;
  console.log(`settlement ${txHash}`);
  console.log(link(txHash));
}

export async function runAgentDemo(): Promise<void> {
  if (process.argv.includes("--preprod")) await runPreprod();
  else await runDevnet();
}
