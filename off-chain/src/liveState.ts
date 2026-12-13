// Live state of the preprod network, read through any Mesh fetcher, and the
// executor that turns the selector's decision into transactions. Used by the
// dashboard (in the browser) and by the MCP server (in Node). Browser-safe.

import { MeshWallet, resolvePaymentKeyHash, type IFetcher, type TxBuilder, type UTxO } from "@meshsdk/core";

import { distributeCapital, limitsOf, loadMandate, planCapital, type LiveMandate, type MandateRecord } from "./capital.js";
import { settleBatch, type Party, type RegisteredObligation } from "./chain.js";
import { DEMO_WALLETS } from "./demoWallets.js";
import { readObligationDatum } from "./plutusData.js";
import { outputAddress, quantityOf, utxoRef, type Deployment } from "./protocol.js";
import { selectTopology, type Balances, type BookItem, type Selection, type TopologyStep } from "./topologies.js";

export type PreprodRecord = {
  deployment: Deployment;
  settingsTx: string;
  wallets: { id: string; address: string }[];
  mandates: MandateRecord[];
};

export type LiveCompany = {
  id: string;
  name: string;
  short: string;
  address: string;
  keyHash: string;
  lovelace: bigint;
  mock: bigint;
  mandate?: LiveMandate;
  mandateLovelace?: bigint;
};

export type LiveObligation = {
  txHash: string;
  outputIndex: number;
  nft: string;
  utxo: UTxO;
  debtor: string;
  creditor: string;
  /** "wallet": key credentials of demo wallets. "mandate": script credentials of mandates. */
  via: "wallet" | "mandate" | "other";
  amount: bigint;
  due: bigint;
};

export type LiveState = {
  at: number;
  companies: LiveCompany[];
  obligations: LiveObligation[];
};

export const shortName = (name: string) => name.split(" ")[0] ?? name;

export function mockUnit(deployment: Deployment): string {
  return deployment.mockPolicy + deployment.mockTokenName;
}

export async function readLiveState(provider: IFetcher, record: PreprodRecord): Promise<LiveState> {
  const unit = mockUnit(record.deployment);
  const companies: LiveCompany[] = await Promise.all(
    record.wallets.map(async (wallet) => {
      const demo = DEMO_WALLETS.find((item) => item.id === wallet.id);
      const utxos = await provider.fetchAddressUTxOs(wallet.address);
      const mandateRecord = record.mandates.find((item) => item.id === wallet.id);
      let mandate: LiveMandate | undefined;
      let mandateLovelace: bigint | undefined;
      if (mandateRecord) {
        mandate = await loadMandate(provider, mandateRecord, unit);
        const at = await provider.fetchAddressUTxOs(mandateRecord.address);
        mandateLovelace = at.reduce((sum, item) => sum + quantityOf(item, "lovelace"), 0n);
      }
      return {
        id: wallet.id,
        name: demo?.name ?? wallet.id,
        short: shortName(demo?.name ?? wallet.id),
        address: wallet.address,
        keyHash: resolvePaymentKeyHash(wallet.address),
        lovelace: utxos.reduce((sum, item) => sum + quantityOf(item, "lovelace"), 0n),
        mock: utxos.reduce((sum, item) => sum + quantityOf(item, unit), 0n),
        mandate,
        mandateLovelace,
      };
    }),
  );
  const open = await provider.fetchAddressUTxOs(record.deployment.obligationAddress);
  const obligations: LiveObligation[] = [];
  for (const utxo of open) {
    const raw = (utxo.output as { plutusData?: string }).plutusData;
    const units = (utxo.output.amount ?? []).map((asset) => asset.unit);
    const nft = units.find((item) => item.startsWith(record.deployment.obligationPolicy));
    if (!raw || !nft) continue;
    try {
      const datum = readObligationDatum(raw);
      const who = (credential: { kind: "key" | "script"; hash: string }) => {
        if (credential.kind === "key") {
          const company = companies.find((item) => item.keyHash === credential.hash);
          return { id: company?.id ?? credential.hash, via: company ? ("wallet" as const) : ("other" as const) };
        }
        const mandate = record.mandates.find((item) => item.hash === credential.hash);
        return { id: mandate?.id ?? credential.hash, via: mandate ? ("mandate" as const) : ("other" as const) };
      };
      const debtor = who(datum.debtor);
      const creditor = who(datum.creditor);
      const ref = utxoRef(utxo);
      obligations.push({
        txHash: ref.txHash,
        outputIndex: ref.outputIndex,
        nft,
        utxo,
        debtor: debtor.id,
        creditor: creditor.id,
        via: debtor.via === creditor.via ? debtor.via : "other",
        amount: datum.amount,
        due: datum.due,
      });
    } catch {
      // An output that is not an obligation datum is not drawn.
    }
  }
  return { at: Date.now(), companies, obligations };
}

export function bookOf(state: LiveState): BookItem[] {
  return state.obligations
    .filter((item) => item.via === "wallet")
    .map((item) => ({
      debtor: item.debtor,
      creditor: item.creditor,
      amount: Number(item.amount),
      ref: `${item.txHash}#${item.outputIndex}`,
    }));
}

export function walletBalances(state: LiveState): Balances {
  return Object.fromEntries(state.companies.map((item) => [item.id, Number(item.mock)]));
}

export function mandateBalances(state: LiveState): Balances {
  return Object.fromEntries(
    state.companies.filter((item) => item.mandate).map((item) => [item.id, Number(item.mandate!.total)]),
  );
}

export function selectOnLive(state: LiveState, record: PreprodRecord, instruction?: string, lang: "es" | "en" = "es"): Selection {
  const mandates = state.companies
    .filter((item) => item.mandate)
    .map((item) => limitsOf(item.mandate!, record.mandates, Date.now()));
  return selectTopology({
    book: bookOf(state),
    balances: walletBalances(state),
    mandateBalances: mandateBalances(state),
    mandates,
    feeCapBps: record.deployment.feeCapBps,
    instruction,
    companies: state.companies.map((item) => ({ id: item.id, name: item.name })),
    lang,
  });
}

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
