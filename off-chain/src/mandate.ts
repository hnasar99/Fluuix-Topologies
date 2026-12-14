// Mesh builders for the agent mandate. The script is parameterized by the
// one-shot seed, so each company gets its own hash. That hash is the payment
// address, the stake credential, and the NFT policy.

import {
  authorizationParts,
  type Credential,
} from "@contracts-library/meshjs";
import {
  applyParamsToScript,
  certificate,
  collateral,
  guard,
  mint,
  output,
  referenceInput,
  resolveScriptHash,
  spend,
  validity,
  withdrawal,
  type Data,
  type UTxO,
} from "@meshsdk/core";

import { findValidator, LANGUAGE_VERSION, requireBlueprint } from "./contract.js";
import {
  nftName,
  nftNameOfUtxo,
  obligationData,
  scriptAddress,
  utxoRef,
  type Deployment,
} from "./protocol.js";

/** UTF-8 hex of the asset name `mandate`. */
export const MANDATE_TOKEN_NAME = "6d616e64617465";

const con = (alternative: number, fields: Data[]): Data => ({ alternative, fields });

/** Aiken `Bool` is `False | True`, so false is constructor 0 and true is 1. */
export const boolData = (value: boolean): Data => con(value ? 1 : 0, []);

export type MandateTerms = {
  owner: string;
  agent: string;
  canSettleNetting: boolean;
  maxAmountPerTx: bigint;
  maxAmountPerPeriod: bigint;
  periodLength: bigint;
  periodStart: bigint;
  spentInPeriod: bigint;
  allowedScripts: string[];
  expiry: bigint;
  revoked: boolean;
  assetPolicy: string;
  assetName: string;
};

/** Field order is the order of the Aiken `Mandate` record. */
export function mandateData(terms: MandateTerms): Data {
  return con(0, [
    terms.owner,
    terms.agent,
    boolData(terms.canSettleNetting),
    terms.maxAmountPerTx,
    terms.maxAmountPerPeriod,
    terms.periodLength,
    terms.periodStart,
    terms.spentInPeriod,
    terms.allowedScripts,
    terms.expiry,
    boolData(terms.revoked),
    con(0, [terms.assetPolicy, terms.assetName]),
  ]);
}

/** Constructor order of `MandateAction`: Owner, Settle, Capital, Register. */
export const MandateRedeemer = {
  Owner: con(0, []),
  Settle: con(1, []),
  Capital: con(2, []),
  Register: con(3, []),
} as const;

export type CompiledMandate = {
  code: string;
  hash: string;
  address: string;
  seed: { txHash: string; outputIndex: number };
};

export function compileMandate(
  seed: { txHash: string; outputIndex: number },
  networkId: 0 | 1,
): CompiledMandate {
  const code = applyParamsToScript(
    findValidator(requireBlueprint(), "agent_mandate.else"),
    [con(0, [seed.txHash, seed.outputIndex])],
    "Mesh",
  );
  return {
    code,
    hash: resolveScriptHash(code, LANGUAGE_VERSION),
    address: scriptAddress(code, networkId),
    seed,
  };
}

export function scriptCredential(hash: string): Credential {
  return { kind: "script", hash };
}

export function openMandateParts(input: {
  deployment: Deployment;
  mandate: CompiledMandate;
  seed: UTxO;
  terms: MandateTerms;
  mockAmount: bigint;
}) {
  const nft = input.mandate.hash + MANDATE_TOKEN_NAME;
  const mock = input.deployment.mockPolicy + input.deployment.mockTokenName;
  const signers = [authorizationParts({ kind: "key", hash: input.terms.owner }, undefined)];
  if (input.terms.owner !== input.deployment.operatorHash) {
    signers.push(authorizationParts({ kind: "key", hash: input.deployment.operatorHash }, undefined));
  }
  return [
    ...signers,
    spend.pubKey({ utxo: input.seed, label: "mandate-seed" }),
    mint.plutus({
      script: { code: input.mandate.code, version: LANGUAGE_VERSION },
      redeemer: { data: MandateRedeemer.Owner },
      assets: { [MANDATE_TOKEN_NAME]: 1n },
    }),
    // The mock token is minted into the mandate. A real asset (tUSDM) cannot be
    // minted: the output below takes it from the payer's own wallet.
    ...(input.deployment.mockScript
      ? [
          mint.plutus({
            script: { code: input.deployment.mockScript, version: LANGUAGE_VERSION },
            redeemer: { data: con(0, []) },
            assets: { [input.deployment.mockTokenName]: input.mockAmount },
          }),
        ]
      : []),
    output({
      label: "mandate",
      address: input.mandate.address,
      value: {
        lovelace: 10_000_000n,
        [nft]: 1n,
        [mock]: input.mockAmount,
      },
      datum: { type: "inline" as const, data: mandateData(input.terms) },
    }),
  ];
}

export function registerMandateStakeParts(mandate: CompiledMandate) {
  return [
    certificate.stakeRegistration({
      stake: { type: "SCRIPT", value: mandate.hash },
      witness: {
        plutus: { code: mandate.code, version: LANGUAGE_VERSION },
        redeemer: { data: MandateRedeemer.Owner },
      },
    }),
  ];
}

export type MandateParty = {
  code: string;
  hash: string;
  address: string;
  utxo: UTxO;
  agent: string;
  terms: MandateTerms;
};

/** Both companies authorize. The mock token stays on each mandate. */
export function registerMandateObligationParts(input: {
  deployment: Deployment;
  settings: UTxO;
  debtor: MandateParty;
  creditor: MandateParty;
  amount: bigint;
  due: bigint;
  seed: UTxO;
  until: number;
}) {
  const ref = utxoRef(input.seed);
  const name = nftName(ref.txHash, ref.outputIndex);
  const unit = input.deployment.obligationPolicy + name;
  const authorizer = (party: MandateParty) =>
    authorizationParts(scriptCredential(party.hash), {
      scriptCbor: party.code,
      redeemer: MandateRedeemer.Register,
      version: LANGUAGE_VERSION,
    });
  return [
    validity({ until: input.until }),
    referenceInput({ utxo: input.settings, label: "settings" }),
    referenceInput({ utxo: input.debtor.utxo, label: "debtor-mandate" }),
    referenceInput({ utxo: input.creditor.utxo, label: "creditor-mandate" }),
    authorizer(input.debtor),
    authorizer(input.creditor),
    guard.pubKey({ keyHash: input.debtor.agent }),
    guard.pubKey({ keyHash: input.creditor.agent }),
    spend.pubKey({ utxo: input.seed, label: "obligation-seed" }),
    mint.plutus({
      script: { code: input.deployment.obligationScript, version: LANGUAGE_VERSION },
      redeemer: {
        data: (tx: { output: (label: string) => Data }) =>
          con(0, [tx.output("obligation"), con(0, [ref.txHash, ref.outputIndex])]),
      },
      assets: { [name]: 1n },
    }),
    output({
      label: "obligation",
      address: input.deployment.obligationAddress,
      value: { lovelace: 5_000_000n, [unit]: 1n },
      datum: {
        type: "inline" as const,
        data: obligationData({
          debtor: scriptCredential(input.debtor.hash),
          creditor: scriptCredential(input.creditor.hash),
          amount: input.amount,
          policy: input.deployment.mockPolicy,
          name: input.deployment.mockTokenName,
          due: input.due,
        }),
      },
    }),
  ];
}

/**
 * The net debtor's agent spends the mandate and withdraws 0. Creditors are
 * paid at their script addresses. The fee residual of the mock token stays on
 * the debtor, so the transaction has no key output.
 */
export function settleMandateParts(input: {
  deployment: Deployment;
  settings: UTxO;
  debtor: MandateParty;
  obligations: UTxO[];
  pay: bigint;
  hold: bigint;
  lovelace: bigint;
  receipts: { address: string; amount: bigint }[];
  collateralUtxo: UTxO;
  until: number;
}) {
  const unit = input.deployment.mockPolicy + input.deployment.mockTokenName;
  const nft = input.debtor.hash + MANDATE_TOKEN_NAME;
  const change = input.hold - input.pay;
  if (change < 0n) throw new Error("The debtor mandate does not hold enough of the mock token");
  const burns: Record<string, bigint> = {};
  const parts: unknown[] = [
    validity({ until: input.until }),
    referenceInput({ utxo: input.settings, label: "settings" }),
    withdrawal.plutus({
      script: { code: input.deployment.nettingScript, version: LANGUAGE_VERSION },
      redeemer: { data: con(0, []) },
      amount: 0n,
    }),
    authorizationParts(scriptCredential(input.debtor.hash), {
      scriptCbor: input.debtor.code,
      redeemer: MandateRedeemer.Settle,
      version: LANGUAGE_VERSION,
    }),
    guard.pubKey({ keyHash: input.debtor.agent }),
    collateral({ utxo: input.collateralUtxo }),
    spend.plutus({
      utxo: input.debtor.utxo,
      script: { code: input.debtor.code, version: LANGUAGE_VERSION },
      redeemer: { data: MandateRedeemer.Settle },
      label: "mandate",
    }),
  ];
  for (const obligation of input.obligations) {
    const name = nftNameOfUtxo(obligation, input.deployment.obligationPolicy);
    burns[name] = -1n;
    parts.push(
      spend.plutus({
        utxo: obligation,
        script: { code: input.deployment.obligationScript, version: LANGUAGE_VERSION },
        redeemer: { data: con(0, []) },
        label: "settle",
      }),
    );
  }
  const back: Record<string, bigint> = {
    lovelace: input.lovelace,
    [nft]: 1n,
  };
  if (change > 0n) back[unit] = change;
  parts.push(
    output({
      address: input.debtor.address,
      value: back,
      datum: { type: "inline" as const, data: mandateData(input.debtor.terms) },
      label: "mandate-change",
    }),
  );
  parts.push(
    mint.plutus({
      script: { code: input.deployment.obligationScript, version: LANGUAGE_VERSION },
      redeemer: { data: con(1, []) },
      assets: burns,
    }),
  );
  for (const receipt of input.receipts) {
    if (receipt.amount <= 0n) continue;
    parts.push(
      output({
        address: receipt.address,
        value: { lovelace: 3_000_000n, [unit]: receipt.amount },
        label: "receipt",
      }),
    );
  }
  return parts;
}
