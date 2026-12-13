// Live state of the preprod network, read through any Mesh fetcher. Used by the
// dashboard (in the browser), the demo API and the MCP server (in Node).
// Browser-safe: it holds no keys. The executor that signs lives in executor.ts.

import { resolvePaymentKeyHash, type IFetcher, type UTxO } from "@meshsdk/core";

import { limitsOf, loadMandate, type LiveMandate, type MandateRecord } from "./capital.js";
import { DEMO_NAMES } from "./demoNames.js";
import { readObligationDatum } from "./plutusData.js";
import { quantityOf, utxoRef, type Deployment } from "./protocol.js";
import { selectTopology, type Balances, type BookItem, type Selection } from "./topologies.js";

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
      const demo = DEMO_NAMES.find((item) => item.id === wallet.id);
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
