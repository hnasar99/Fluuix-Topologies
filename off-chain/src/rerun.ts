// Re-run the exercise with the published demo wallets: register a fresh ring
// of obligations (debtor and creditor both sign each one), wait for each to
// land, and settle the ring in one netting transaction. Browser-safe.

import type { IFetcher, MeshWallet, TxBuilder, UTxO } from "@meshsdk/core";

import { freshUtxos, outputAt, planSettlement, settleBatch, settleBatchChained, type Party, type RegisteredObligation } from "./chain.js";
import { runPlan, type Labeler, type RunNode, type RunResult, type TxEvent } from "./parallel.js";
import { buildAndSubmit, keyCredential, outputAddress, pickSeed, registerObligationParts, submitParts, type Deployment } from "./protocol.js";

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

/**
 * The ring as a parallel plan. Registrations of different debtors share no
 * input, so they go out in one batch; the settlement spends their unconfirmed
 * obligation outputs and the debtor's unconfirmed change, so it is chained
 * behind them and sent without waiting for a block.
 */
export async function rerunRingParallel(input: {
  builder: TxBuilder;
  provider: IFetcher;
  deployment: Deployment;
  settingsTx: string;
  parties: Party[];
  legs: RingLeg[];
  due: bigint;
  /** Hashes of registrations already confirmed in an earlier attempt, by leg index. */
  registered?: (string | null | undefined)[];
  settle?: boolean;
  label: Labeler;
  emit: (event: TxEvent) => void;
}): Promise<{ results: RunResult[]; registrations: (string | null)[]; settlement: string | null }> {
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
  const mockUnit = input.deployment.mockPolicy + input.deployment.mockTokenName;
  const registeredObligations = new Map<number, RegisteredObligation>();
  const nodes: RunNode[] = [];
  const regIds: string[] = [];
  for (const [index, leg] of input.legs.entries()) {
    const existing = input.registered?.[index];
    if (existing) {
      const utxo = await outputAt(input.provider, existing, input.deployment.obligationAddress);
      registeredObligations.set(index, { txHash: existing, utxo, debtor: leg.debtor, creditor: leg.creditor, amount: leg.amount, due: input.due });
      continue;
    }
    const id = `reg${index}`;
    regIds.push(id);
    nodes.push({
      id,
      label: `${leg.debtor} → ${leg.creditor} · ${leg.amount}`,
      kind: "register",
      resources: [`wallet:${leg.debtor}`],
      needs: [],
      chainable: true,
      run: async (chain) => {
        const debtor = party(leg.debtor);
        const creditor = party(leg.creditor);
        const seed = pickSeed(await chain.utxosAt(debtor.address));
        const built = await buildAndSubmit(
          input.builder,
          registerObligationParts({
            deployment: input.deployment,
            settings,
            debtor: keyCredential(debtor.address),
            creditor: keyCredential(creditor.address),
            amount: leg.amount,
            due: input.due,
            seed,
          }),
          debtor.wallet,
          [debtor.wallet, creditor.wallet],
          undefined,
          undefined,
          chain.after,
          chain,
        );
        const out = built.outputs.find((item) => item.address === input.deployment.obligationAddress);
        if (!out) throw new Error("La transacción no creó la obligación");
        registeredObligations.set(index, { txHash: built.txHash, utxo: out as unknown as UTxO, debtor: leg.debtor, creditor: leg.creditor, amount: leg.amount, due: input.due });
        return built;
      },
    });
  }
  if (input.settle !== false) {
    const plan = planSettlement(input.legs, input.deployment.feeCapBps);
    nodes.push({
      id: "settle",
      label: plan.debtorId,
      kind: "settle",
      resources: [`wallet:${plan.debtorId}`],
      needs: regIds,
      chainable: true,
      run: (chain) =>
        settleBatchChained({
          builder: input.builder,
          provider: input.provider,
          payer: party(plan.debtorId).wallet,
          deployment: input.deployment,
          settings,
          obligations: input.legs.map((_, index) => registeredObligations.get(index)!),
          parties: input.parties,
          chain,
        }),
    });
  }
  const results = await runPlan({ provider: input.provider, nodes, mockUnit, label: input.label, emit: input.emit });
  const hashOf = (id: string) => results.find((item) => item.id === id)?.hash ?? null;
  return {
    results,
    registrations: input.legs.map((_, index) => input.registered?.[index] ?? hashOf(`reg${index}`)),
    settlement: hashOf("settle"),
  };
}

