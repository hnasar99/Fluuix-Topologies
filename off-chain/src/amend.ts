// Amending a mandate: the owner rewrites its terms with the Owner redeemer
// (same transaction shape as renew.ts: the NFT stays on the script, receipts
// with a readable datum are folded in). The change is checked against the
// public demo policy first (attention.ts validateAmendment): caps within
// bounds, only demo mandate scripts and the netting script on the allowlist,
// never a key address, owner/agent/asset unchanged. Testnet, mock token.

import type { IFetcher, MeshWallet, TxBuilder, UTxO } from "@meshsdk/core";

import { amendedTerms, coherent, validateAmendment, type AmendChange } from "./attention.js";
import type { MandateRecord } from "./capital.js";
import type { MandateTerms } from "./mandate.js";
import { confirmed, isPureAda, notifySubmitted, outputAddress, quantityOf, type Built } from "./protocol.js";
import { renewParts, selectRenewInputs } from "./renew.js";

const FEE_BUDGET = 6_000_000n;

export type AmendPolicy = { allowedHashes: string[]; nettingHash: string };

/** The new terms and the problems the public policy finds; does not sign. */
export function planAmendment(record: MandateRecord, old: MandateTerms, change: AmendChange, policy: AmendPolicy, now: number) {
  const next = amendedTerms(old, coherent(old, change), now);
  const problems = validateAmendment(old, next, { ...policy, selfHash: record.hash, now });
  return { next, problems };
}

/**
 * amendOnce with a retry when the node refuses the transaction because an input
 * is already spent (the read side lagged the previous action). A refused
 * transaction did not land, and a rebuild reads the inputs again.
 */
export async function amendMandate(input: Parameters<typeof amendOnce>[0]): ReturnType<typeof amendOnce> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await amendOnce(input);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= 3 || !/ledger refused|BadInputsUTxO|UnknownInput|already been spent|ValueNotConserved/i.test(message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 15_000));
    }
  }
}

async function amendOnce(input: {
  builder: TxBuilder;
  provider: IFetcher;
  record: MandateRecord;
  unit: string;
  change: AmendChange;
  policy: AmendPolicy;
  owner: MeshWallet;
  ownerHash: string;
  wait?: boolean;
  now?: number;
}): Promise<{ txHash: string; old: MandateTerms; terms: MandateTerms }> {
  const now = input.now ?? Date.now();
  const utxos = await input.provider.fetchAddressUTxOs(input.record.address);
  const inputs = selectRenewInputs(input.record, utxos);
  if (inputs.terms.owner !== input.ownerHash) throw new Error("The signer is not the owner of " + input.record.id);
  const { next, problems } = planAmendment(input.record, inputs.terms, input.change, input.policy, now);
  if (problems.length) throw new Error("amendment refused: " + problems.join("; "));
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
  const parts = renewParts({ record: input.record, inputs, newTerms: next, unit: input.unit, ownerHash: input.ownerHash, collateralUtxo });
  const built: Built = await input.builder.build(parts as never, {
    collateralReturn: false,
    topUpCollateral: false,
    payer: { changeAddress: address, utxos: fees },
  });
  await built.sign({ signers: [input.owner], partial: false });
  try {
    await built.submit();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('"status":404')) throw error;
  }
  notifySubmitted(built.txHash);
  if (input.wait !== false) {
    await confirmed(input.provider, built.txHash);
    // The address index can lag the block: wait until the new mandate output and
    // the owner's change are visible, so the next action does not pick spent inputs.
    for (let i = 0; i < 40; i++) {
      const [at, mine] = await Promise.all([input.provider.fetchAddressUTxOs(input.record.address), input.provider.fetchAddressUTxOs(address)]);
      const seen = (list: UTxO[]) => list.some((u) => (u.input?.txHash ?? (u as unknown as { txHash?: string }).txHash) === built.txHash);
      if (seen(at) && seen(mine)) break;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
  return { txHash: built.txHash, old: inputs.terms, terms: next };
}
