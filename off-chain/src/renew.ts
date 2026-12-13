// Renewing a mandate: the owner moves the mandate to a new expiry without
// changing its script hash, address, NFT or allowlist. agent_mandate's Owner
// redeemer lets the owner key spend the mandate output and recreate it with
// any datum, as long as the NFT stays on the script, so this is one
// transaction per mandate and the other mandates' allowlists stay valid.
//
// The same transaction consolidates every output at the mandate address that
// carries a readable inline datum (the capital receipts) into the single NFT
// output, so the mock token and the tADA end up in one place. Outputs without
// a datum cannot be spent by the validator and are left alone.
// Testnet only, mock token only.

import { collateral, guard, output, spend, type IFetcher, type MeshWallet, type TxBuilder, type UTxO } from "@meshsdk/core";

import { LANGUAGE_VERSION } from "./contract.js";
import { MANDATE_TOKEN_NAME, MandateRedeemer, mandateData, type MandateTerms } from "./mandate.js";
import { readMandateDatum } from "./plutusData.js";
import { confirmed, isPureAda, notifySubmitted, outputAddress, quantityOf, type Built } from "./protocol.js";
import type { MandateRecord } from "./capital.js";

/** Lovelace the owner brings for the fee. */
const FEE_BUDGET = 6_000_000n;

/** The new terms: exactly the old ones with the expiry moved. Refuses to shorten the mandate or to revive a revoked one. */
export function renewedTerms(old: MandateTerms, expiry: bigint): MandateTerms {
  if (old.revoked) throw new Error("The mandate is revoked; renewing it would silently un-revoke it");
  if (expiry <= old.expiry) throw new Error("The new expiry " + expiry + " is not later than the current one " + old.expiry);
  return { ...old, expiry };
}

export type RenewInputs = { nft: UTxO; receipts: UTxO[]; skipped: UTxO[]; terms: MandateTerms };

const inlineDatum = (utxo: UTxO) => (utxo.output as { plutusData?: string }).plutusData;

/** Splits the outputs at the mandate address into the NFT output, spendable receipts, and outputs the validator can never spend. */
export function selectRenewInputs(record: MandateRecord, utxos: UTxO[]): RenewInputs {
  const nftUnit = record.hash + MANDATE_TOKEN_NAME;
  const nft = utxos.find((item) => quantityOf(item, nftUnit) === 1n);
  if (!nft) throw new Error("The mandate of " + record.id + " has no NFT output");
  const raw = inlineDatum(nft);
  if (!raw) throw new Error("The NFT output of " + record.id + " has no inline datum");
  const terms = readMandateDatum(raw);
  const receipts: UTxO[] = [];
  const skipped: UTxO[] = [];
  for (const item of utxos) {
    if (item === nft) continue;
    const datum = inlineDatum(item);
    let readable = false;
    if (datum) {
      try {
        readMandateDatum(datum);
        readable = true;
      } catch {
        readable = false;
      }
    }
    // Only plain lovelace + metered asset receipts are folded in.
    (readable ? receipts : skipped).push(item);
  }
  return { nft, receipts, skipped, terms };
}

export function renewParts(input: {
  record: MandateRecord;
  inputs: RenewInputs;
  newTerms: MandateTerms;
  unit: string;
  ownerHash: string;
  collateralUtxo: UTxO;
}) {
  const nftUnit = input.record.hash + MANDATE_TOKEN_NAME;
  const spending = [input.inputs.nft, ...input.inputs.receipts];
  const back: Record<string, bigint> = {
    lovelace: spending.reduce((sum, item) => sum + quantityOf(item, "lovelace"), 0n),
    [nftUnit]: 1n,
  };
  const mock = spending.reduce((sum, item) => sum + quantityOf(item, input.unit), 0n);
  if (mock > 0n) back[input.unit] = mock;
  return [
    guard.pubKey({ keyHash: input.ownerHash }) as never,
    collateral({ utxo: input.collateralUtxo }) as never,
    ...spending.map(
      (utxo) =>
        spend.plutus({
          utxo,
          script: { code: input.record.code, version: LANGUAGE_VERSION },
          redeemer: { data: MandateRedeemer.Owner },
          label: "mandate-renew",
        }) as never,
    ),
    output({
      address: input.record.address,
      value: back,
      datum: { type: "inline" as const, data: mandateData(input.newTerms) },
      label: "mandate-renewed",
    }) as never,
  ];
}

/** Build, sign (owner key) and submit one renewal. Returns the tx hash once it is in a block. */
export async function renewMandate(input: {
  builder: TxBuilder;
  provider: IFetcher;
  record: MandateRecord;
  unit: string;
  expiry: bigint;
  owner: MeshWallet;
  ownerHash: string;
  wait?: boolean;
}): Promise<{ txHash: string; consolidated: number; skipped: number; terms: MandateTerms }> {
  const utxos = await input.provider.fetchAddressUTxOs(input.record.address);
  const inputs = selectRenewInputs(input.record, utxos);
  if (inputs.terms.owner !== input.ownerHash) throw new Error("The signer is not the owner of " + input.record.id);
  const newTerms = renewedTerms(inputs.terms, input.expiry);
  const address = await input.owner.getChangeAddress();
  const own = await input.provider.fetchAddressUTxOs(address);
  const pure = own.filter((utxo) => isPureAda(utxo) && outputAddress(utxo) === address);
  pure.sort((a, b) => Number(quantityOf(b, "lovelace") - quantityOf(a, "lovelace")));
  const collateralUtxo = pure.find((utxo) => quantityOf(utxo, "lovelace") >= 5_000_000n);
  if (!collateralUtxo) throw new Error("The owner wallet has no collateral output (5 tADA or more)");
  const fees: UTxO[] = [];
  let funded = 0n;
  for (const utxo of pure.filter((item) => item !== collateralUtxo).reverse()) {
    if (funded >= FEE_BUDGET) break;
    fees.push(utxo);
    funded += quantityOf(utxo, "lovelace");
  }
  if (funded < FEE_BUDGET) throw new Error("The owner wallet has too little tADA for the fee");
  const parts = renewParts({ record: input.record, inputs, newTerms, unit: input.unit, ownerHash: input.ownerHash, collateralUtxo });
  const built: Built = await input.builder.build(parts as never, {
    collateralReturn: false,
    topUpCollateral: false,
    payer: { changeAddress: address, utxos: fees },
  });
  await built.sign({ signers: [input.owner], partial: false });
  try {
    await built.submit();
  } catch (error) {
    // Demeter has returned 404 after the node already accepted the body.
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('"status":404')) throw error;
  }
  notifySubmitted(built.txHash);
  if (input.wait !== false) await confirmed(input.provider, built.txHash);
  return { txHash: built.txHash, consolidated: inputs.receipts.length, skipped: inputs.skipped.length, terms: newTerms };
}
