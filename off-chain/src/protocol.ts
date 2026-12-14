// Transaction builders for Fluuix Topologies. Browser-safe: no filesystem.

import { blake2b } from "@noble/hashes/blake2b";
import {
  authorizationParts,
  credentialToData,
  launchParts,
  paramsToData,
  SETTINGS_TOKEN_NAME,
  type Credential,
} from "@contracts-library/meshjs";
import {
  applyParamsToScript,
  BlockfrostProvider,
  certificate,
  mint,
  output,
  referenceInput,
  resolvePaymentKeyHash,
  resolveScriptHash,
  serializePlutusScript,
  spend,
  withdrawal,
  type Data,
  type IFetcher,
  type MeshWallet,
  type TxBuilder,
  type UTxO,
} from "@meshsdk/core";

import { findValidator, LANGUAGE_VERSION, requireBlueprint } from "./contract.js";

/** Hex asset name of the mock token. The token has no value. */
export const MOCK_TOKEN_NAME = "4d4f434b";

/**
 * USDCx on Cardano preprod. Swap it in by changing the settlement asset in
 * Settings. The validators do not mention this unit.
 */
export const USDCX_PREPROD = {
  policy: "31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf66",
  name: "5553444378",
} as const;

/**
 * Moneta's tUSDM on Cardano preprod (CIP-67 label 333 + "tUSDM"), 6 decimals. A
 * real, faucet-issued test asset that Hernán's deployer holds. Post-submission:
 * the judged deployment settles the mock token; a second deployment settles this.
 */
export const TUSDM_PREPROD = {
  policy: "e675b46e4d2242c991a8932a99db3044e80515ae14b4c4ccf6b3f4c9",
  name: "0014df10745553444d",
  ticker: "tUSDM",
  decimals: 6,
} as const;

/** The asset a deployment settles in. It lives in the Settings datum; no validator mentions it. */
export type SettlementAsset = { policy: string; name: string; ticker?: string; decimals?: number };

export const APPLY_DELAY_MS = 60_000;
export const FEE_CAP_BPS = 20;
export const MAX_PARTIES = 12;

const con = (alternative: number, fields: Data[]): Data => ({ alternative, fields });

export type Deployment = {
  settingsPolicy: string;
  settingsTokenName: string;
  settingsAddress: string;
  settingsScript: string;
  obligationScript: string;
  obligationPolicy: string;
  obligationAddress: string;
  nettingScript: string;
  nettingHash: string;
  mockScript: string;
  mockPolicy: string;
  mockTokenName: string;
  operatorHash: string;
  operatorAddress: string;
  feeCapBps: number;
  maxParties: number;
  /**
   * Set only when the settlement asset is an existing token and not the mock one.
   * Then mockPolicy and mockTokenName hold that asset (the names are kept so
   * records written before this field existed still load) and mockScript is "".
   */
  settlementTicker?: string;
  settlementDecimals?: number;
};

export type BuiltScripts = {
  deployment: Deployment;
};

type Ref = { txHash: string; outputIndex: number };

export function nftName(txHash: string, outputIndex: number): string {
  const id = Buffer.from(txHash, "hex");
  const index = Buffer.alloc(8);
  index.writeBigUInt64BE(BigInt(outputIndex));
  return Buffer.from(blake2b(Buffer.concat([id, index]), { dkLen: 32 })).toString("hex");
}

/**
 * A Blockfrost-compatible provider. A custom URL (Demeter, a local indexer)
 * does not send a project id on its own; pass one and it goes in the
 * `project_id` header.
 */
export function openBlockfrost(urlOrKey: string, projectId?: string): BlockfrostProvider {
  const provider = new BlockfrostProvider(urlOrKey);
  if (urlOrKey.startsWith("http") || urlOrKey.startsWith("/")) {
    const client = provider as unknown as {
      _axiosInstance: { defaults: { headers: { common: Record<string, string> } } };
      _network: string;
    };
    if (projectId) client._axiosInstance.defaults.headers.common.project_id = projectId;
    client._network = "preprod";
  }
  return provider;
}

export function keyCredential(address: string): Credential {
  return { kind: "key", hash: resolvePaymentKeyHash(address) };
}

export function minReceipt(net: bigint, feeCapBps: number): bigint {
  return net - (net * BigInt(feeCapBps)) / 10_000n;
}

export function compileScripts(
  seed: Ref,
  operator: Credential,
  operatorAddress: string,
  networkId: 0 | 1,
  options?: { feeCapBps?: number; maxParties?: number; settlementAsset?: SettlementAsset },
): BuiltScripts {
  const blueprint = requireBlueprint();
  const feeCapBps = options?.feeCapBps ?? FEE_CAP_BPS;
  const maxParties = options?.maxParties ?? MAX_PARTIES;
  const settingsCode = applyParamsToScript(
    findValidator(blueprint, "settings_typed.mint"),
    paramsToData({
      seedUtxo: seed,
      proposeAuth: operator,
      applyAuth: operator,
      applyDelay: APPLY_DELAY_MS,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    }),
    "Mesh",
  );
  const settingsPolicy = resolveScriptHash(settingsCode, LANGUAGE_VERSION);
  const obligationCode = applyParamsToScript(
    findValidator(blueprint, "obligation.mint"),
    [settingsPolicy, SETTINGS_TOKEN_NAME],
    "Mesh",
  );
  const obligationPolicy = resolveScriptHash(obligationCode, LANGUAGE_VERSION);
  const nettingCode = applyParamsToScript(
    findValidator(blueprint, "netting.withdraw"),
    [settingsPolicy, SETTINGS_TOKEN_NAME, obligationPolicy],
    "Mesh",
  );
  const nettingHash = resolveScriptHash(nettingCode, LANGUAGE_VERSION);
  const external = options?.settlementAsset;
  const mockCode = external
    ? ""
    : applyParamsToScript(findValidator(blueprint, "mock_stablecoin.mint"), [credentialToData(operator)], "Mesh");
  return {
    deployment: {
      settingsPolicy,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      settingsAddress: scriptAddress(settingsCode, networkId),
      settingsScript: settingsCode,
      obligationScript: obligationCode,
      obligationPolicy,
      obligationAddress: scriptAddress(obligationCode, networkId),
      nettingScript: nettingCode,
      nettingHash,
      mockScript: mockCode,
      mockPolicy: external ? external.policy : resolveScriptHash(mockCode, LANGUAGE_VERSION),
      mockTokenName: external ? external.name : MOCK_TOKEN_NAME,
      operatorHash: operator.hash,
      operatorAddress,
      feeCapBps,
      maxParties,
      ...(external ? { settlementTicker: external.ticker ?? "", settlementDecimals: external.decimals ?? 0 } : {}),
    },
  };
}

/** policy + name of the asset a deployment settles in (the mock token unless the deployment names another). */
export const settlementUnit = (deployment: Deployment): string => deployment.mockPolicy + deployment.mockTokenName;

/** True when the settlement asset is the mock token that this deployment's own script mints. */
export const settlesInMock = (deployment: Deployment): boolean => deployment.mockScript !== "";

export const settlementTicker = (deployment: Deployment): string => deployment.settlementTicker || "MOCK";

export const settlementDecimals = (deployment: Deployment): number => deployment.settlementDecimals ?? 0;

/** 10 tUSDM at 6 decimals is 10_000_000n. Whole units in, base units out. */
export const toBaseUnits = (whole: number | bigint, decimals: number): bigint => BigInt(whole) * 10n ** BigInt(decimals);

/** Base units as text with the decimals, trailing zeros trimmed: 1_996_000 at 6 is "1.996". */
export function formatUnits(amount: bigint, decimals: number): string {
  if (decimals <= 0) return amount.toString();
  const negative = amount < 0n;
  const digits = (negative ? -amount : amount).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, -decimals);
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return (negative ? "-" : "") + whole + (fraction ? "." + fraction : "");
}

/** `NetworkSettings { config }`, the single field `settings_typed` admits. */
export function networkConfigData(deployment: Deployment): Data {
  const asset = con(0, [deployment.mockPolicy, deployment.mockTokenName]);
  const config = con(0, [
    asset,
    deployment.feeCapBps,
    credentialToData({ kind: "key", hash: deployment.operatorHash }),
    deployment.maxParties,
    credentialToData({ kind: "script", hash: deployment.nettingHash }),
  ]);
  return con(0, [config]);
}

export function obligationData(input: {
  debtor: Credential;
  creditor: Credential;
  amount: bigint;
  policy: string;
  name: string;
  due: bigint;
}): Data {
  return con(0, [
    credentialToData(input.debtor),
    credentialToData(input.creditor),
    input.amount,
    con(0, [input.policy, input.name]),
    input.due,
  ]);
}

export function launchNetworkParts(scripts: BuiltScripts, seed: UTxO, networkId: 0 | 1) {
  const operator = { kind: "key" as const, hash: scripts.deployment.operatorHash };
  return launchParts({
    script: { code: scripts.deployment.settingsScript, version: LANGUAGE_VERSION },
    seedUtxo: seed,
    datum: { current: networkConfigData(scripts.deployment), next: null, nextApply: null },
    applyAuth: operator,
    networkId,
    minUtxoLovelace: 5_000_000n,
  });
}

export function registerNettingParts(deployment: Deployment) {
  return [
    certificate.stakeRegistration({
      stake: { type: "SCRIPT", value: deployment.nettingHash },
      witness: {
        plutus: { code: deployment.nettingScript, version: LANGUAGE_VERSION },
        redeemer: { data: con(0, []) },
      },
    }),
  ];
}

export function mintMockParts(deployment: Deployment, payments: { address: string; amount: bigint }[]) {
  if (!settlesInMock(deployment)) {
    throw new Error("This deployment settles in " + settlementTicker(deployment) + ", which this code cannot mint. Send it from a wallet that holds it.");
  }
  const total = payments.reduce((sum, item) => sum + item.amount, 0n);
  const unit = deployment.mockPolicy + deployment.mockTokenName;
  return [
    authorizationParts({ kind: "key", hash: deployment.operatorHash }, undefined),
    mint.plutus({
      script: { code: deployment.mockScript, version: LANGUAGE_VERSION },
      redeemer: { data: con(0, []) },
      assets: { [deployment.mockTokenName]: total },
    }),
    ...payments.map((item) =>
      output({
        address: item.address,
        value: { lovelace: 5_000_000n, [unit]: item.amount },
        label: "mock",
      }),
    ),
  ];
}

export function registerObligationParts(input: {
  deployment: Deployment;
  settings: UTxO;
  debtor: Credential;
  creditor: Credential;
  amount: bigint;
  due: bigint;
  seed: UTxO;
}) {
  const ref = utxoRef(input.seed);
  const name = nftName(ref.txHash, ref.outputIndex);
  const unit = input.deployment.obligationPolicy + name;
  return [
    referenceInput({ utxo: input.settings, label: "settings" }),
    authorizationParts(input.debtor, undefined),
    authorizationParts(input.creditor, undefined),
    spend.pubKey({ utxo: input.seed, label: "seed" }),
    mint.plutus({
      script: { code: input.deployment.obligationScript, version: LANGUAGE_VERSION },
      redeemer: {
        data: (tx) => con(0, [tx.output("obligation"), con(0, [ref.txHash, ref.outputIndex])]),
      },
      assets: { [name]: 1n },
    }),
    output({
      label: "obligation",
      address: input.deployment.obligationAddress,
      value: { lovelace: 5_000_000n, [unit]: 1n },
      datum: {
        type: "inline",
        data: obligationData({
          debtor: input.debtor,
          creditor: input.creditor,
          amount: input.amount,
          policy: input.deployment.mockPolicy,
          name: input.deployment.mockTokenName,
          due: input.due,
        }),
      },
    }),
  ];
}

export type TokenLeg = {
  utxo: UTxO;
  address: string;
  hold: bigint;
  pay: bigint;
  lovelace: bigint;
};

/**
 * One settlement. The payer covers fees and the lovelace on receipt outputs.
 * Each debtor's mock-token UTxO is spent explicitly and the surplus is paid
 * back to that debtor, so the payer's change cannot take the tokens.
 * Debtors with a negative net must sign.
 */
/** Both parties authorize and the NFT is burned. No netting withdrawal. */
export function cancelObligationParts(
  deployment: Deployment,
  utxo: UTxO,
  debtor: Credential,
  creditor: Credential,
) {
  const name = nftNameOfUtxo(utxo, deployment.obligationPolicy);
  return [
    authorizationParts(debtor, undefined),
    authorizationParts(creditor, undefined),
    spend.plutus({
      utxo,
      script: { code: deployment.obligationScript, version: LANGUAGE_VERSION },
      redeemer: { data: con(1, []) },
      label: "cancel",
    }),
    mint.plutus({
      script: { code: deployment.obligationScript, version: LANGUAGE_VERSION },
      redeemer: { data: con(1, []) },
      assets: { [name]: -1n },
    }),
  ];
}

export function settlementParts(input: {
  deployment: Deployment;
  settings: UTxO;
  obligations: UTxO[];
  debtors: Credential[];
  legs: TokenLeg[];
  receipts: { address: string; amount: bigint }[];
}) {
  const unit = input.deployment.mockPolicy + input.deployment.mockTokenName;
  const burns: Record<string, bigint> = {};
  const parts: unknown[] = [
    referenceInput({ utxo: input.settings, label: "settings" }),
    withdrawal.plutus({
      script: { code: input.deployment.nettingScript, version: LANGUAGE_VERSION },
      redeemer: { data: con(0, []) },
      amount: 0n,
    }),
    ...input.debtors.map((debtor) => authorizationParts(debtor, undefined)),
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
  for (const leg of input.legs) {
    parts.push(spend.pubKey({ utxo: leg.utxo, label: "debtor" }));
    const back: Record<string, bigint> = { lovelace: leg.lovelace };
    const change = leg.hold - leg.pay;
    if (change < 0n) throw new Error("A debtor does not hold enough of the settlement asset");
    if (change > 0n) back[unit] = change;
    parts.push(output({ address: leg.address, value: back, label: "debtor-change" }));
  }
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

export type SubmitExtras = {
  /**
   * Send leftover lovelace here instead of the payer's own address. A mandate
   * spend rejects every key output, so settlement change has to land on the
   * script.
   */
  changeAddress?: string;
  /** UTxOs the builder may spend for the fee. Defaults to the payer wallet. */
  utxos?: UTxO[];
  /** `false` omits the collateral-return output, which would be a key address. */
  collateralReturn?: boolean;
  /** `false` keeps the builder from adding collateral inputs of its own. */
  topUpCollateral?: boolean;
};

let submitHook: ((hash: string) => void) | null = null;

/** The demo API sets this to stream "submitted" before the block confirms. One run at a time per instance. */
export function setSubmitHook(hook: ((hash: string) => void) | null): void {
  submitHook = hook;
}

export function notifySubmitted(hash: string): void {
  try {
    submitHook?.(hash);
  } catch {
    // A listener must never break a transaction.
  }
}

/** A built transaction, with its resolved inputs, outputs and redeemers. */
export type Built = Awaited<ReturnType<TxBuilder["build"]>>;

/**
 * Build, sign and submit without waiting for a block. after lists
 * transactions built before this one that the provider may not know yet: their
 * inputs are not selected again and their change and outputs can be spent, so
 * a tx can spend the unconfirmed output of the previous one.
 */
export async function buildAndSubmit(
  builder: TxBuilder,
  parts: unknown[],
  payer: MeshWallet,
  signers: MeshWallet[],
  canSelect?: (utxo: { txHash: string; outputIndex: number }) => boolean,
  extras?: SubmitExtras,
  after?: Built[],
  hooks?: { onBuilt?: (built: Built) => void; onSubmitted?: (built: Built) => void },
): Promise<Built> {
  const paying = extras?.changeAddress
    ? { changeAddress: extras.changeAddress, utxos: extras.utxos ?? (await payer.getUtxos()) }
    : payer;
  const built = await builder.build(parts as never, {
    payer: paying,
    canSelect,
    collateralReturn: extras?.collateralReturn,
    topUpCollateral: extras?.topUpCollateral,
    ...(after && after.length ? { after: after as never } : {}),
  });
  hooks?.onBuilt?.(built);
  const signersOnce = [...new Set(signers)];
  await built.sign({ signers: signersOnce, partial: false });
  try {
    await built.submit();
  } catch (error) {
    // Demeter has returned 404 after the node already accepted the body.
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('"status":404')) throw error;
  }
  hooks?.onSubmitted?.(built);
  return built;
}

export async function submitParts(
  builder: TxBuilder,
  provider: IFetcher,
  parts: unknown[],
  payer: MeshWallet,
  signers: MeshWallet[],
  canSelect?: (utxo: { txHash: string; outputIndex: number }) => boolean,
  extras?: SubmitExtras,
): Promise<string> {
  const built = await buildAndSubmit(builder, parts, payer, signers, canSelect, extras);
  notifySubmitted(built.txHash);
  await confirmed(provider, built.txHash);
  return built.txHash;
}

export async function confirmed(provider: IFetcher, txHash: string): Promise<void> {
  for (let attempt = 0; attempt < 180; attempt += 1) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // The indexer answers 404 until the transaction is in a block.
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Transaction ${txHash} was not confirmed in time`);
}

export async function waitForUtxos(
  provider: IFetcher,
  address: string,
  minimum: number,
): Promise<UTxO[]> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const utxos = await provider.fetchAddressUTxOs(address);
    if (utxos.length >= minimum) return utxos;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Timed out waiting for UTxOs at ${address}`);
}

export function utxoRef(utxo: UTxO): Ref {
  if ("input" in utxo && utxo.input) return utxo.input;
  const flat = utxo as unknown as Ref;
  return { txHash: flat.txHash, outputIndex: flat.outputIndex };
}

export function quantityOf(utxo: UTxO, unit: string): bigint {
  const flat = utxo as unknown as { value?: Record<string, bigint | string> };
  if (flat.value && !Array.isArray(flat.value)) return BigInt(flat.value[unit] ?? 0);
  const amounts = utxo.output?.amount ?? [];
  const hit = amounts.find((asset) => asset.unit === unit);
  return hit ? BigInt(hit.quantity) : 0n;
}

export function outputAddress(utxo: UTxO): string {
  if (utxo.output?.address) return utxo.output.address;
  return (utxo as unknown as { address?: string }).address ?? "";
}

export function isPureAda(utxo: UTxO): boolean {
  const flat = utxo as unknown as { value?: Record<string, bigint> };
  if (flat.value && !Array.isArray(flat.value)) {
    return Object.keys(flat.value).every((unit) => unit === "lovelace");
  }
  const amounts = utxo.output?.amount ?? [];
  return amounts.length > 0 && amounts.every((asset) => asset.unit === "lovelace");
}

/** Largest pure-ADA UTxO, leaving another one behind for collateral. */
export function pickSeed(utxos: UTxO[]): UTxO {
  const pure = utxos.filter((utxo) => isPureAda(utxo) && quantityOf(utxo, "lovelace") >= 5_000_000n);
  if (pure.length < 2) {
    throw new Error("The payer needs two pure-ADA UTxOs: one to spend as a seed and one for collateral.");
  }
  pure.sort((a, b) => Number(quantityOf(b, "lovelace") - quantityOf(a, "lovelace")));
  return pure[0]!;
}

export function holding(utxos: UTxO[], unit: string): UTxO | undefined {
  return utxos.find((utxo) => quantityOf(utxo, unit) > 0n);
}

export function nftNameOfUtxo(utxo: UTxO, policy: string): string {
  const flat = utxo as unknown as { value?: Record<string, bigint> };
  const units =
    flat.value && !Array.isArray(flat.value)
      ? Object.keys(flat.value)
      : (utxo.output?.amount ?? []).map((asset) => asset.unit);
  const unit = units.find((item) => item.startsWith(policy) && item.length > policy.length);
  if (!unit) throw new Error("Obligation UTxO has no NFT");
  return unit.slice(policy.length);
}

export function scriptAddress(code: string, networkId: 0 | 1): string {
  return serializePlutusScript({ code, version: LANGUAGE_VERSION }, undefined, networkId).address;
}

export function excludedRefs(utxos: UTxO[]) {
  const refs = utxos.map(utxoRef);
  return (utxo: { txHash: string; outputIndex: number }) =>
    !refs.some((ref) => ref.txHash === utxo.txHash && ref.outputIndex === utxo.outputIndex);
}
