// Executor: turns the selector's decision into signed preprod transactions.
// It signs with the published demo owner keys (demoWallets.ts: testnet keys,
// worth nothing), so it runs in Node only: the demo API and the MCP server.
// The browser bundle never imports it.

import { MeshWallet, resolvePaymentKeyHash, type IFetcher, type TxBuilder } from "@meshsdk/core";

import { distributeCapital, loadMandate, planCapital } from "./capital.js";
import { settleBatch, settleBatchChained, type Party, type RegisteredObligation } from "./chain.js";
import { runPlan, type Labeler, type RunNode, type TxEvent } from "./parallel.js";
import type { Built } from "./protocol.js";
import { DEMO_WALLETS } from "./demoWallets.js";
import { mockUnit, type LiveState, type PreprodRecord } from "./liveState.js";
import { outputAddress } from "./protocol.js";
import type { Selection, TopologyStep } from "./topologies.js";

export type StepResult = { step: TopologyStep; txHashes: string[]; error?: string };

export type ExecEvent = { index: number; status: "building" | "confirmed" | "failed" | "skipped"; txHash?: string; note?: string };

const walletCache = new Map<string, Promise<MeshWallet>>();

export function demoWallet(provider: IFetcher, id: string): Promise<MeshWallet> {
  const key = id;
  let cached = walletCache.get(key);
  if (!cached) {
    const spec = DEMO_WALLETS.find((item) => item.id === id);
    if (!spec) throw new Error(`No hay billetera demo para ${id}`);
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider as never,
      key: { type: "mnemonic", words: spec.words.split(" ") },
    });
    cached = wallet.init().then(() => wallet);
    walletCache.set(key, cached);
  }
  return cached;
}

/**
 * Run the on-chain steps of a selection. Netting settles key-wallet
 * obligations through the netting withdraw-0. Balancer and split run one
 * Capital transaction per source mandate, signed by the mandate's owner key
 * (the published demo wallet). Simulated steps are skipped.
 */
export async function executeSelection(input: {
  builder: TxBuilder;
  provider: IFetcher;
  record: PreprodRecord;
  state: LiveState;
  selection: Selection;
  onEvent?: (event: ExecEvent) => void;
}): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const unit = mockUnit(input.record.deployment);
  for (const [index, step] of input.selection.steps.entries()) {
    if (!step.onChain || step.blocked) {
      input.onEvent?.({ index, status: "skipped", note: step.blocked ? "Bloqueado por el mandato" : "Simulación" });
      results.push({ step, txHashes: [] });
      continue;
    }
    try {
      if (step.kind === "netting") {
        const refs = new Set((step.batch ?? []).map((item) => item.ref));
        const chosen = input.state.obligations.filter((item) => refs.has(`${item.txHash}#${item.outputIndex}`));
        const parties: Party[] = [];
        for (const id of new Set(chosen.flatMap((item) => [item.debtor, item.creditor]))) {
          const wallet = await demoWallet(input.provider, id);
          parties.push({ id, wallet, address: await wallet.getChangeAddress() });
        }
        const obligations: RegisteredObligation[] = chosen.map((item) => ({
          txHash: item.txHash,
          utxo: item.utxo,
          debtor: item.debtor,
          creditor: item.creditor,
          amount: item.amount,
          due: item.due,
        }));
        const settingsUtxos = await input.provider.fetchUTxOs(input.record.settingsTx);
        const settings = settingsUtxos.find((utxo) => outputAddress(utxo) === input.record.deployment.settingsAddress);
        if (!settings) throw new Error("No está el UTxO de Settings");
        const debtorId = (step.transfers[0]?.from ?? "") || parties[0]!.id;
        input.onEvent?.({ index, status: "building" });
        const txHash = await settleBatch({
          builder: input.builder,
          provider: input.provider,
          payer: parties.find((party) => party.id === debtorId)!.wallet,
          deployment: input.record.deployment,
          settings,
          obligations,
          parties,
        });
        input.onEvent?.({ index, status: "confirmed", txHash });
        results.push({ step, txHashes: [txHash] });
        continue;
      }
      const hashes: string[] = [];
      for (const move of step.capital ?? []) {
        const live = await Promise.all(input.record.mandates.map((item) => loadMandate(input.provider, item, unit)));
        const source = live.find((item) => item.id === move.source);
        if (!source) throw new Error(`${move.source} no tiene mandato`);
        const plan = planCapital({ source, all: input.record.mandates, total: BigInt(move.total), split: move.split, now: Date.now() });
        if (!plan.ok) throw new Error(plan.checks.filter((check) => !check.ok).map((check) => check.detail).join(" "));
        const signer = await demoWallet(input.provider, move.source);
        input.onEvent?.({ index, status: "building" });
        const txHash = await distributeCapital({
          builder: input.builder,
          provider: input.provider,
          deployment: input.record.deployment,
          signer,
          signerHash: resolvePaymentKeyHash(await signer.getChangeAddress()),
          source,
          destinations: live,
          plan,
        });
        hashes.push(txHash);
        input.onEvent?.({ index, status: "confirmed", txHash });
      }
      results.push({ step, txHashes: hashes });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      input.onEvent?.({ index, status: "failed", note: message });
      results.push({ step, txHashes: [], error: message });
      break;
    }
  }
  return results;
}

/**
 * The same selection as one parallel plan. Netting and each Capital move are
 * separate transactions with disjoint inputs (their own wallet and mandate), so
 * they go out together. Two moves from the same mandate conflict: the second
 * reads the confirmed mandate state, so it waits for a block.
 */
export async function executeSelectionParallel(input: {
  builder: TxBuilder;
  provider: IFetcher;
  record: PreprodRecord;
  state: LiveState;
  selection: Selection;
  label: Labeler;
  onEvent?: (event: ExecEvent) => void;
  emit: (event: TxEvent) => void;
}): Promise<StepResult[]> {
  const unit = mockUnit(input.record.deployment);
  const nodes: RunNode[] = [];
  const owner = new Map<string, number>();
  for (const [index, step] of input.selection.steps.entries()) {
    if (!step.onChain || step.blocked) {
      input.onEvent?.({ index, status: "skipped", note: step.blocked ? "Bloqueado por el mandato" : "Simulación" });
      continue;
    }
    if (step.kind === "netting") {
      const refs = new Set((step.batch ?? []).map((item) => item.ref));
      const chosen = input.state.obligations.filter((item) => refs.has(`${item.txHash}#${item.outputIndex}`));
      const debtorId = (step.transfers[0]?.from ?? "") || chosen[0]?.debtor || "";
      const id = `s${index}`;
      owner.set(id, index);
      nodes.push({
        id,
        label: debtorId,
        kind: "netting",
        resources: [`wallet:${debtorId}`],
        needs: [],
        chainable: true,
        run: async (chain) => {
          const parties: Party[] = [];
          for (const party of new Set(chosen.flatMap((item) => [item.debtor, item.creditor]))) {
            const wallet = await demoWallet(input.provider, party);
            parties.push({ id: party, wallet, address: await wallet.getChangeAddress() });
          }
          const settingsUtxos = await input.provider.fetchUTxOs(input.record.settingsTx);
          const settings = settingsUtxos.find((utxo) => outputAddress(utxo) === input.record.deployment.settingsAddress);
          if (!settings) throw new Error("No está el UTxO de Settings");
          const payer = parties.find((party) => party.id === debtorId) ?? parties[0]!;
          return settleBatchChained({
            builder: input.builder,
            provider: input.provider,
            payer: payer.wallet,
            deployment: input.record.deployment,
            settings,
            obligations: chosen.map((item) => ({ txHash: item.txHash, utxo: item.utxo, debtor: item.debtor, creditor: item.creditor, amount: item.amount, due: item.due })),
            parties,
            chain,
          });
        },
      });
      continue;
    }
    for (const [k, move] of (step.capital ?? []).entries()) {
      const id = `s${index}m${k}`;
      owner.set(id, index);
      nodes.push({
        id,
        label: `${move.source} → ${move.split.map((leg) => leg.to).join(", ")}`,
        kind: "capital",
        resources: [`wallet:${move.source}`, `mandate:${move.source}`],
        needs: [],
        chainable: false,
        run: async (chain) => {
          const live = await Promise.all(input.record.mandates.map((item) => loadMandate(input.provider, item, unit)));
          const source = live.find((item) => item.id === move.source);
          if (!source) throw new Error(`${move.source} no tiene mandato`);
          const plan = planCapital({ source, all: input.record.mandates, total: BigInt(move.total), split: move.split, now: Date.now() });
          if (!plan.ok) throw new Error(plan.checks.filter((check) => !check.ok).map((check) => check.detail).join(" "));
          const signer = await demoWallet(input.provider, move.source);
          let built: Built | undefined;
          await distributeCapital({
            builder: input.builder,
            provider: input.provider,
            deployment: input.record.deployment,
            signer,
            signerHash: resolvePaymentKeyHash(await signer.getChangeAddress()),
            source,
            destinations: live,
            plan,
            wait: false,
            hooks: {
              onBuilt: (item) => {
                built = item;
                chain.onBuilt?.(item);
              },
              onSubmitted: (item) => chain.onSubmitted?.(item),
            },
          });
          return built!;
        },
      });
    }
  }
  const emit = (event: TxEvent) => {
    input.emit(event);
    if (event.type !== "tx") return;
    const index = owner.get(event.id);
    if (index === undefined) return;
    if (event.status === "building" && !event.hash) input.onEvent?.({ index, status: "building" });
    if (event.status === "confirmed") input.onEvent?.({ index, status: "confirmed", txHash: event.hash });
    if (event.status === "failed") input.onEvent?.({ index, status: "failed", note: event.error });
    if (event.status === "skipped") input.onEvent?.({ index, status: "skipped", note: "depends on a failed tx" });
  };
  const results = await runPlan({ provider: input.provider, nodes, mockUnit: unit, label: input.label, emit });
  return input.selection.steps.map((step, index) => {
    const mine = results.filter((item) => owner.get(item.id) === index);
    return {
      step,
      txHashes: mine.flatMap((item) => (item.hash ? [item.hash] : [])),
      error: mine.find((item) => item.error)?.error,
    };
  });
}
