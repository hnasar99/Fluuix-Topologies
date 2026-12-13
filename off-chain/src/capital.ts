// Capital under the agent mandate: one transaction moves the metered asset
// from a company's mandate to other mandates on its allowed_scripts list.
// agent_mandate checks the caps and the destinations; this module checks the
// same rules first so a refused plan never reaches the node. Browser-safe.

import { collateral, guard, output, spend, validity, type IFetcher, type MeshWallet, type TxBuilder, type UTxO } from "@meshsdk/core";

import { LANGUAGE_VERSION } from "./contract.js";
import { MANDATE_TOKEN_NAME, MandateRedeemer, mandateData, type MandateTerms } from "./mandate.js";
import { readMandateDatum } from "./plutusData.js";
import { confirmed, isPureAda, notifySubmitted, outputAddress, quantityOf, type Built, type Deployment } from "./protocol.js";
import { checkCapital, splitAmounts, type CapitalCheck, type MandateLimits, type SplitLeg } from "./topologies.js";

export type MandateRecord = { id: string; hash: string; address: string; code: string };

export type LiveMandate = MandateRecord & {
  terms: MandateTerms;
  /** The output holding the mandate NFT. Capital spends only this one. */
  utxo: UTxO;
  hold: bigint;
  /** Metered asset across every output at the mandate address. */
  total: bigint;
};

export type CapitalPlan = {
  ok: boolean;
  source: string;
  total: bigint;
  legs: { to: string; address: string; amount: bigint }[];
  checks: CapitalCheck[];
  nextSpent: bigint;
  nextStart: bigint;
};

/** Agent transactions carry a short window. It must end before the expiry. */
export const CAPITAL_WINDOW_MS = 5 * 60_000;

/** Lovelace the signer brings: fee upper bound plus 2.5 tADA per receipt, with room. */
const FEE_BUDGET = 9_000_000n;

function plutusDataOf(utxo: UTxO): string | undefined {
  return (utxo.output as { plutusData?: string }).plutusData;
}

export async function loadMandate(provider: IFetcher, record: MandateRecord, unit: string): Promise<LiveMandate> {
  const utxos = await provider.fetchAddressUTxOs(record.address);
  const nft = record.hash + MANDATE_TOKEN_NAME;
  const utxo = utxos.find((item) => quantityOf(item, nft) === 1n);
  if (!utxo) throw new Error(`El mandato de ${record.id} no tiene su NFT`);
  const raw = plutusDataOf(utxo);
  if (!raw) throw new Error(`El mandato de ${record.id} no tiene datum inline`);
  const terms = readMandateDatum(raw);
  return {
    ...record,
    terms,
    utxo,
    hold: quantityOf(utxo, unit),
    total: utxos.reduce((sum, item) => sum + quantityOf(item, unit), 0n),
  };
}

/** Period accounting exactly as agent_mandate's accounted(). */
export function periodAfter(terms: MandateTerms, now: bigint, amount: bigint) {
  const rolled = terms.periodLength > 0n && now >= terms.periodStart + terms.periodLength;
  const start = rolled ? now : terms.periodStart;
  const already = rolled ? 0n : terms.spentInPeriod;
  return { start, already, spent: already + amount, left: terms.maxAmountPerPeriod - already };
}

export function limitsOf(mandate: LiveMandate, all: MandateRecord[], now: number): MandateLimits {
  const period = periodAfter(mandate.terms, BigInt(now), 0n);
  return {
    id: mandate.id,
    allowed: mandate.terms.allowedScripts
      .map((hash) => all.find((item) => item.hash === hash)?.id)
      .filter((id): id is string => Boolean(id)),
    maxPerTx: Number(mandate.terms.maxAmountPerTx),
    periodLeft: Number(period.left),
    hold: Number(mandate.hold),
    active: !mandate.terms.revoked && now + CAPITAL_WINDOW_MS <= Number(mandate.terms.expiry),
  };
}

export function planCapital(input: {
  source: LiveMandate;
  all: MandateRecord[];
  total: bigint;
  split: SplitLeg[];
  now: number;
  nameOf?: (id: string) => string;
  lang?: "es" | "en";
}): CapitalPlan {
  const limits = limitsOf(input.source, input.all, input.now);
  const checks = checkCapital(limits, Number(input.total), input.split, input.nameOf, input.lang);
  const legs = splitAmounts(Number(input.total), input.split).map((leg) => {
    const target = input.all.find((item) => item.id === leg.to);
    return { to: leg.to, address: target?.address ?? "", amount: BigInt(leg.amount) };
  });
  if (legs.some((leg) => !leg.address)) {
    checks.push({ id: "known", label: "Destino conocido", ok: false, detail: "Un destino no tiene mandato." });
  }
  const period = periodAfter(input.source.terms, BigInt(input.now), input.total);
  return {
    ok: checks.every((check) => check.ok),
    source: input.source.id,
    total: input.total,
    legs,
    checks,
    nextSpent: period.spent,
    nextStart: period.start,
  };
}

/**
 * Transaction parts of one Capital spend. Each receipt carries the receiving
 * mandate's datum inline, so its owner can spend it later (the validator
 * refuses outputs without a datum).
 */
export function capitalParts(input: {
  deployment: Deployment;
  source: LiveMandate;
  destinations: LiveMandate[];
  plan: CapitalPlan;
  signerHash: string;
  collateralUtxo: UTxO;
  from: number;
  until: number;
  skipChecks?: boolean;
  /** Lovelace folded into the continuing mandate output: the fee inputs' leftover. */
  extraLovelace?: bigint;
}) {
  if (!input.plan.ok && !input.skipChecks) {
    throw new Error(`Plan rechazado: ${input.plan.checks.filter((c) => !c.ok).map((c) => c.label).join(", ")}`);
  }
  const unit = input.deployment.mockPolicy + input.deployment.mockTokenName;
  const nft = input.source.hash + MANDATE_TOKEN_NAME;
  const change = input.source.hold - input.plan.total;
  const back: Record<string, bigint> = {
    lovelace: quantityOf(input.source.utxo, "lovelace") + (input.extraLovelace ?? 0n),
    [nft]: 1n,
  };
  if (change > 0n) back[unit] = change;
  const parts: unknown[] = [
    validity({ from: input.from, until: input.until }),
    guard.pubKey({ keyHash: input.signerHash }),
    collateral({ utxo: input.collateralUtxo }),
    spend.plutus({
      utxo: input.source.utxo,
      script: { code: input.source.code, version: LANGUAGE_VERSION },
      redeemer: { data: MandateRedeemer.Capital },
      label: "mandate",
    }),
    output({
      address: input.source.address,
      value: back,
      datum: {
        type: "inline" as const,
        data: mandateData({ ...input.source.terms, spentInPeriod: input.plan.nextSpent, periodStart: input.plan.nextStart }),
      },
      label: "mandate-change",
    }),
  ];
  for (const leg of input.plan.legs) {
    if (leg.amount <= 0n) continue;
    const target = input.destinations.find((item) => item.id === leg.to);
    parts.push(
      output({
        address: leg.address,
        value: { lovelace: 2_500_000n, [unit]: leg.amount },
        datum: target ? { type: "inline" as const, data: mandateData(target.terms) } : undefined,
        label: "capital",
      }),
    );
  }
  return parts;
}

/** Lovelace added to the fee of the second pass, so a slightly larger script budget still fits. */
export const FEE_MARGIN = 30_000n;

type FirstPass = {
  fee: bigint;
  selectedInputs: readonly { txHash: string; outputIndex: number; value: { lovelace: bigint } }[];
  change: readonly { value: { lovelace: bigint; [unit: string]: bigint } }[];
};

/**
 * Where the fee inputs' leftover goes. agent_mandate refuses any output to a
 * key address in a Capital transaction, so the change cannot go back to the
 * signer. A plain change output at the mandate address would carry no datum,
 * and the validator can never spend an output without one: that lovelace
 * would be locked for good. So the first pass sizes the fee, and the second
 * pass folds the leftover into the continuing mandate output, which keeps its
 * datum (the owner can withdraw it with the Owner redeemer), and leaves no
 * change output at all.
 */
export function foldChange(first: FirstPass): { fee: bigint; extraLovelace: bigint; inputs: { txHash: string; outputIndex: number }[] } {
  for (const item of first.change) {
    if (Object.keys(item.value).some((unit) => unit !== "lovelace" && item.value[unit]! > 0n)) {
      throw new Error("The fee inputs carry tokens; only pure-ADA outputs pay the Capital fee");
    }
  }
  const leftover = first.change.reduce((sum, item) => sum + item.value.lovelace, 0n);
  if (leftover < FEE_MARGIN) throw new Error("The fee inputs leave too little to fold into the mandate");
  return {
    fee: first.fee + FEE_MARGIN,
    extraLovelace: leftover - FEE_MARGIN,
    inputs: first.selectedInputs.map((item) => ({ txHash: item.txHash, outputIndex: item.outputIndex })),
  };
}

const refKey = (txHash: string, outputIndex: number) => txHash + "#" + outputIndex;

/**
 * Build, sign and submit one Capital transaction. The signer is the agent key
 * or the owner key of the source mandate. It pays the fee from small pure-ADA
 * outputs. Two passes: the first sizes the fee, the second folds the leftover
 * into the continuing mandate output (see foldChange), so no lovelace is left
 * at the mandate address without a datum.
 */
export async function distributeCapital(input: {
  builder: TxBuilder;
  provider: IFetcher;
  deployment: Deployment;
  signer: MeshWallet;
  signerHash: string;
  source: LiveMandate;
  destinations: LiveMandate[];
  plan: CapitalPlan;
  now?: number;
  skipChecks?: boolean;
  /** false: return once submitted, without waiting for a block. */
  wait?: boolean;
  hooks?: { onBuilt?: (built: Built) => void; onSubmitted?: (built: Built) => void };
}): Promise<string> {
  const address = await input.signer.getChangeAddress();
  const utxos = await input.provider.fetchAddressUTxOs(address);
  const pure = utxos.filter((utxo) => isPureAda(utxo) && outputAddress(utxo) === address);
  pure.sort((a, b) => Number(quantityOf(b, "lovelace") - quantityOf(a, "lovelace")));
  const collateralUtxo = pure.find((utxo) => quantityOf(utxo, "lovelace") >= 5_000_000n);
  if (!collateralUtxo) throw new Error("La billetera firmante no tiene un UTxO de colateral (5 tADA o más)");
  const rest = pure.filter((utxo) => utxo !== collateralUtxo).reverse();
  const fees: UTxO[] = [];
  let funded = 0n;
  for (const utxo of rest) {
    if (funded >= FEE_BUDGET) break;
    fees.push(utxo);
    funded += quantityOf(utxo, "lovelace");
  }
  if (funded < FEE_BUDGET) throw new Error("La billetera firmante no tiene tADA suficiente para el fee y las salidas");
  const now = input.now ?? Date.now();
  const parts = (extraLovelace: bigint) =>
    capitalParts({
      deployment: input.deployment,
      source: input.source,
      destinations: input.destinations,
      plan: input.plan,
      signerHash: input.signerHash,
      collateralUtxo,
      from: now - 60_000,
      until: now + CAPITAL_WINDOW_MS - 60_000,
      skipChecks: input.skipChecks,
      extraLovelace,
    });
  const common = { collateralReturn: false, topUpCollateral: false } as const;
  const first = await input.builder.build(parts(0n) as never, {
    ...common,
    payer: { changeAddress: input.source.address, utxos: fees },
  });
  const fold = foldChange(first as unknown as FirstPass);
  const chosen = new Set(fold.inputs.map((item) => refKey(item.txHash, item.outputIndex)));
  const built = await input.builder.build(parts(fold.extraLovelace) as never, {
    ...common,
    payer: {
      changeAddress: input.source.address,
      utxos: fees.filter((utxo) => chosen.has(refKey(utxo.input.txHash, utxo.input.outputIndex))),
    },
    coinSelection: (_need, candidates) => candidates.map((item) => ({ txHash: item.txHash, outputIndex: item.outputIndex })),
    fee: fold.fee,
  });
  if (built.change.length > 0) throw new Error("The Capital transaction still has a change output; refusing to lock it");
  input.hooks?.onBuilt?.(built);
  await built.sign({ signers: [input.signer], partial: false });
  try {
    await built.submit();
  } catch (error) {
    // Demeter has returned 404 after the node already accepted the body.
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('"status":404')) throw error;
  }
  input.hooks?.onSubmitted?.(built);
  if (input.wait === false) return built.txHash;
  notifySubmitted(built.txHash);
  await confirmed(input.provider, built.txHash);
  return built.txHash;
}
