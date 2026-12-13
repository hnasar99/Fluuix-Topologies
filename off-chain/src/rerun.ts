// Re-run the exercise with the published demo wallets: register a fresh ring
// of obligations (debtor and creditor both sign each one), wait for each to
// land, and settle the ring in one netting transaction. Browser-safe.

import type { IFetcher, MeshWallet, TxBuilder, UTxO } from "@meshsdk/core";

import { freshUtxos, outputAt, planSettlement, settleBatch, type Party, type RegisteredObligation } from "./chain.js";
import { keyCredential, outputAddress, pickSeed, registerObligationParts, submitParts, type Deployment } from "./protocol.js";

export type RingLeg = { debtor: string; creditor: string; amount: bigint };

export type RerunEvent =
  | { kind: "register"; leg: RingLeg; status: "building" | "confirmed"; txHash?: string }
  | { kind: "settle"; status: "building" | "confirmed"; txHash?: string; debtor?: string };

/** The demo settlement builder needs exactly one net debtor. */
export function checkRing(legs: RingLeg[], feeCapBps: number): string | null {
  if (legs.length < 2) return "Hacen falta al menos dos obligaciones.";
  if (legs.some((leg) => leg.amount <= 0n)) return "Todos los importes tienen que ser positivos.";
  if (legs.some((leg) => leg.debtor === leg.creditor)) return "Una empresa no se puede deber a sí misma.";
  try {
    planSettlement(legs, feeCapBps);
    return null;
  } catch {
    return "El anillo tiene que dejar un solo deudor neto (por ejemplo 100 / 80 / 70).";
  }
}

export async function registerKeyObligation(input: {
  builder: TxBuilder;
  provider: IFetcher;
  deployment: Deployment;
  settings: UTxO;
  debtor: Party;
  creditor: Party;
  amount: bigint;
  due: bigint;
}): Promise<RegisteredObligation> {
  const seed = pickSeed(await freshUtxos(input.provider, input.debtor.address));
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
    input.debtor.wallet,
    [input.debtor.wallet, input.creditor.wallet],
  );
  const utxo = await outputAt(input.provider, txHash, input.deployment.obligationAddress);
  return { txHash, utxo, debtor: input.debtor.id, creditor: input.creditor.id, amount: input.amount, due: input.due };
}

export async function rerunRing(input: {
  builder: TxBuilder;
  provider: IFetcher;
  deployment: Deployment;
  settingsTx: string;
  parties: Party[];
  legs: RingLeg[];
  due: bigint;
  /** false registers the ring and leaves it open, for the agent to net. */
  settle?: boolean;
  onEvent?: (event: RerunEvent) => void;
}): Promise<{ registrations: string[]; settlement: string }> {
  const problem = checkRing(input.legs, input.deployment.feeCapBps);
  if (problem) throw new Error(problem);
  const settingsUtxos = await input.provider.fetchUTxOs(input.settingsTx);
  const settings = settingsUtxos.find((utxo) => outputAddress(utxo) === input.deployment.settingsAddress);
  if (!settings) throw new Error("No está el UTxO de Settings");
  const party = (id: string) => {
    const found = input.parties.find((item) => item.id === id);
    if (!found) throw new Error(`Falta la billetera de ${id}`);
    return found;
  };
  const registered: RegisteredObligation[] = [];
  for (const leg of input.legs) {
    input.onEvent?.({ kind: "register", leg, status: "building" });
    const item = await registerKeyObligation({
      builder: input.builder,
      provider: input.provider,
      deployment: input.deployment,
      settings,
      debtor: party(leg.debtor),
      creditor: party(leg.creditor),
      amount: leg.amount,
      due: input.due,
    });
    registered.push(item);
    input.onEvent?.({ kind: "register", leg, status: "confirmed", txHash: item.txHash });
  }
  if (input.settle === false) return { registrations: registered.map((item) => item.txHash), settlement: "" };
  const plan = planSettlement(input.legs, input.deployment.feeCapBps);
  input.onEvent?.({ kind: "settle", status: "building", debtor: plan.debtorId });
  const payer: MeshWallet = party(plan.debtorId).wallet;
  const settlement = await settleBatch({
    builder: input.builder,
    provider: input.provider,
    payer,
    deployment: input.deployment,
    settings,
    obligations: registered,
    parties: input.parties,
  });
  input.onEvent?.({ kind: "settle", status: "confirmed", txHash: settlement, debtor: plan.debtorId });
  return { registrations: registered.map((item) => item.txHash), settlement };
}
