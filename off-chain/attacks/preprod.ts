// Adversarial proof on Cardano PREPROD (testnet). Mock token, synthetic data.
//
// Every attack below is a transaction crafted by hand: it skips the Radar, the
// MCP server and every off-chain guard, declares its own execution budget (no
// local evaluation), is signed by the keys the attacker really holds, and is
// sent straight to the node through the Blockfrost-compatible API. Each one
// must be rejected by a Plutus script (phase-2 failure at mempool admission),
// so it never reaches a block. Next to each attack, an honest transaction of
// the same shape is submitted and confirmed on preprod.
//
// Run: just attack-preprod   (needs off-chain/.env.local with CARDANO_NETWORK=preprod,
// BLOCKFROST_URL, BLOCKFROST_PROJECT_ID and the deployer MNEMONIC; see .env.example)
//
// Fresh synthetic wallets are brewed per run and kept in off-chain/.attack-runs/
// (gitignored). Results go to security/preprod-attacks.json.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { authorizationParts, type Credential } from "@contracts-library/meshjs";
import {
  collateral,
  mint,
  MeshWallet,
  output,
  referenceInput,
  spend,
  TxBuilder,
  validity,
  withdrawal,
  scriptAddress,
  serializeAddressObj,
  type Data,
  type UTxO,
} from "@meshsdk/core";

import { loadEnv, createProvider, walletFrom } from "../src/node.js";
import {
  confirmed,
  isPureAda,
  keyCredential,
  nftName,
  nftNameOfUtxo,
  obligationData,
  outputAddress,
  quantityOf,
  utxoRef,
  type Deployment,
} from "../src/protocol.js";
import {
  compileMandate,
  MANDATE_TOKEN_NAME,
  mandateData,
  MandateRedeemer,
  openMandateParts,
  type MandateTerms,
} from "../src/mandate.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");
const con = (alternative: number, fields: Data[]): Data => ({ alternative, fields });
const SETTLE = con(0, []);
const CANCEL = con(1, []);
const BURN = con(1, []);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

// ---------------------------------------------------------------- environment

const loaded = loadEnv();
if (!loaded.ok) throw new Error("Missing configuration: " + loaded.missing.join(", "));
const env = loaded.env;
if (env.network !== "preprod" || env.provider.kind !== "blockfrost") {
  throw new Error("attack-preprod only runs against preprod through a Blockfrost-compatible URL");
}
const apiUrl = env.provider.url.replace(/\/$/, "");
const apiHeaders: Record<string, string> = env.provider.projectId
  ? { project_id: env.provider.projectId }
  : {};
const provider = createProvider(env.provider);
const network = "preprod" as const;
const honestBuilder = new TxBuilder({ network, provider, submitter: provider });
// No evaluator: every redeemer carries the budget declared below, unchecked.
const rawBuilder = new TxBuilder({ network, provider, evaluator: null });

const record = JSON.parse(readFileSync(resolve(repo, "frontend/public/preprod.json"), "utf8")) as {
  deployment: Deployment;
  settingsTx: string;
};
const d = record.deployment;
const MOCK = d.mockPolicy + d.mockTokenName;

/** Split the per-transaction maximum (14M mem, 10G steps on preprod) across n redeemers. */
const budget = (n: number) => ({
  mem: Math.floor(13_500_000 / n),
  steps: Math.floor(9_500_000_000 / n),
});

// ------------------------------------------------------------------- results

type ScriptFailure = { script: string; hash: string; scriptInfo: string; error: string };

type AttackResult = {
  id: string;
  title: string;
  honest: string[];
  enforcedBy: string;
  txHash: string;
  submitStatus: number;
  nodeError: string;
  failures: ScriptFailure[];
  onChain: boolean;
  rejected: boolean;
  layer: "script" | "ledger" | "accepted";
};

const honest: Record<string, string> = {};
/** Script hash → validator name, so a node reply names the validator that refused. */
const scriptNames: Record<string, string> = {};
let repliesDir = "";
const honestBudgets: Record<string, unknown> = {};
const attacks: AttackResult[] = [];

/** The node's reply, unescaped, with base64 script bytes elided. */
function readable(body: string): string {
  let text = body;
  for (let round = 0; round < 6; round += 1) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "string") text = parsed;
      else if (parsed && typeof parsed.message === "string") text = parsed.message;
      else text = JSON.stringify(parsed);
      if (typeof parsed !== "string" && !(parsed && typeof parsed.message === "string")) break;
    } catch {
      break;
    }
  }
  return text
    .replace(/\\+n/g, "\n")
    .replace(/\\+"/g, '"')
    .replace(/[A-Za-z0-9+/=]{200,}/g, "<script bytes elided>");
}

function headline(text: string): string {
  const at = text.indexOf("ConwayUtxowFailure");
  if (at < 0) return text.slice(0, 300);
  const plutus = text.indexOf("PlutusFailure", at);
  if (plutus >= 0) return text.slice(at, plutus + "PlutusFailure".length) + " …";
  return text.slice(at, at + 300);
}

function failuresOf(text: string): ScriptFailure[] {
  const out: ScriptFailure[] = [];
  const blocks = text.split("The PlutusV3 script failed:").slice(1);
  for (const block of blocks) {
    const hash = /The script hash is:\s*ScriptHash\s*"?([0-9a-f]{56})/.exec(block)?.[1] ?? "";
    const info = /ScriptInfo:\s*([^\n]+)/.exec(block)?.[1]?.trim() ?? "";
    const kindMatch = /The plutus evaluation error is:\s*([^\n]+)\n([^\n]*)/.exec(block);
    const kind = kindMatch ? (kindMatch[1]!.trim() + " " + kindMatch[2]!.trim()).trim() : "";
    const cause = /Caused by:\s*([^\n]+)/.exec(block)?.[1]?.trim() ?? "";
    out.push({
      script: scriptNames[hash] ?? "unknown",
      hash,
      scriptInfo: info.slice(0, 160),
      error: (kind + (cause ? " Caused by: " + cause : "")).slice(0, 220),
    });
  }
  return out;
}

async function api(path: string, init?: RequestInit): Promise<{ status: number; body: string }> {
  const response = await fetch(apiUrl + path, {
    ...init,
    headers: { ...apiHeaders, ...(init?.headers as Record<string, string> | undefined) },
  });
  return { status: response.status, body: await response.text() };
}

// ------------------------------------------------------------------- wallets

type Actor = { id: string; wallet: MeshWallet; address: string; hash: string; words: string[] };

async function brew(id: string): Promise<Actor> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = await walletFrom(provider, words, 0);
  const address = await wallet.getChangeAddress();
  return { id, wallet, address, hash: keyCredential(address).hash, words };
}

/** Outputs of a confirmed tx. The indexer can 404 a tx it has already shown once, so retry. */
async function outputsOf(txHash: string): Promise<UTxO[]> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return utxos;
    } catch {
      // retry
    }
    await sleep(2000);
  }
  throw new Error("No outputs found for " + txHash);
}

async function utxosOf(address: string): Promise<UTxO[]> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const utxos = await provider.fetchAddressUTxOs(address);
      if (utxos.length > 0) return utxos;
    } catch {
      // Unfunded addresses answer 404.
    }
    await sleep(2000);
  }
  throw new Error("No UTxOs at " + address);
}

function pure(utxos: UTxO[]): UTxO[] {
  return utxos
    .filter((utxo) => isPureAda(utxo) && quantityOf(utxo, "lovelace") >= 5_000_000n)
    .sort((a, b) => Number(quantityOf(b, "lovelace") - quantityOf(a, "lovelace")));
}

const sameRef = (a: { txHash: string; outputIndex: number }, b: { txHash: string; outputIndex: number }) =>
  a.txHash === b.txHash && a.outputIndex === b.outputIndex;
const skip = (refs: UTxO[]) => (utxo: { txHash: string; outputIndex: number }) =>
  !refs.some((ref) => sameRef(utxoRef(ref), utxo));

// ------------------------------------------------------------ submit helpers

type BuildExtras = {
  canSelect?: (utxo: { txHash: string; outputIndex: number }) => boolean;
  changeAddress?: string;
  utxos?: UTxO[];
  collateralReturn?: boolean;
  topUpCollateral?: boolean;
};

async function build(builder: TxBuilder, parts: unknown[], payer: MeshWallet, extras?: BuildExtras) {
  const paying = extras?.changeAddress
    ? { changeAddress: extras.changeAddress, utxos: extras.utxos ?? (await payer.getUtxos()) }
    : payer;
  return builder.build(parts as never, {
    payer: paying,
    canSelect: extras?.canSelect,
    collateralReturn: extras?.collateralReturn,
    topUpCollateral: extras?.topUpCollateral,
  } as never);
}

async function submitHonest(
  name: string,
  parts: unknown[],
  payer: MeshWallet,
  signers: MeshWallet[],
  extras?: BuildExtras,
): Promise<string> {
  const built = await build(honestBuilder, parts, payer, extras);
  await built.sign({ signers: [...new Set(signers)], partial: false });
  try {
    await built.submit();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('"status":404')) throw error;
  }
  await confirmed(provider, built.txHash);
  honest[name] = built.txHash;
  honestBudgets[name] = built.exUnits;
  console.log("  honest  " + name.padEnd(26) + " " + built.txHash);
  return built.txHash;
}

async function attack(input: {
  id: string;
  title: string;
  honest: string[];
  enforcedBy: string;
  parts: unknown[];
  payer: MeshWallet;
  signers: MeshWallet[];
  extras?: BuildExtras;
  expectLedger?: boolean;
}): Promise<void> {
  const built = await build(rawBuilder, input.parts, input.payer, input.extras);
  await built.sign({ signers: [...new Set(input.signers)], partial: false });
  const cbor = built.signedTx!;
  const submitted = await api("/tx/submit", {
    method: "POST",
    headers: { "Content-Type": "application/cbor" },
    body: Buffer.from(cbor, "hex"),
  });
  const accepted = submitted.status >= 200 && submitted.status < 300;
  // Give a block or two to pass before checking the hash is absent.
  await sleep(accepted ? 60_000 : 25_000);
  const lookup = await api("/txs/" + built.txHash);
  const onChain = lookup.status === 200;
  const reply = readable(submitted.body);
  writeFileSync(resolve(repliesDir, input.id + ".txt"), reply + "\n");
  const failures = failuresOf(reply);
  const scriptFailure = failures.length > 0 && /PlutusFailure/.test(reply);
  const layer: AttackResult["layer"] = accepted || onChain ? "accepted" : scriptFailure ? "script" : "ledger";
  const result: AttackResult = {
    id: input.id,
    title: input.title,
    honest: input.honest,
    enforcedBy: input.enforcedBy,
    txHash: built.txHash,
    submitStatus: submitted.status,
    nodeError: headline(reply),
    failures,
    onChain,
    rejected: !accepted && !onChain,
    layer,
  };
  attacks.push(result);
  const verdict = result.rejected ? "REJECTED (" + layer + ")" : "ACCEPTED — VULNERABILITY";
  console.log("  attack  " + input.id.padEnd(4) + " " + verdict.padEnd(22) + " " + input.title);
  for (const failure of failures) console.log("          ✗ " + failure.script + " · " + failure.scriptInfo.slice(0, 70));
  if (!result.rejected || (layer === "ledger" && !input.expectLedger)) {
    console.log("          submit " + submitted.status + ": " + result.nodeError.slice(0, 300));
  }
}

// --------------------------------------------------------------- tx builders

function obligationRegisterParts(o: {
  settings: UTxO;
  seed: UTxO;
  debtor: Credential;
  creditor: Credential;
  amount: bigint;
  signers: string[];
  asset?: { policy: string; name: string };
  forceName?: string;
  ex?: { mem: number; steps: number };
}) {
  const ref = utxoRef(o.seed);
  const name = o.forceName ?? nftName(ref.txHash, ref.outputIndex);
  const asset = o.asset ?? { policy: d.mockPolicy, name: d.mockTokenName };
  return [
    referenceInput({ utxo: o.settings, label: "settings" }),
    ...o.signers.map((hash) => authorizationParts({ kind: "key", hash }, undefined)),
    spend.pubKey({ utxo: o.seed, label: "seed" }),
    mint.plutus({
      script: { code: d.obligationScript, version: "V3" },
      redeemer: {
        data: (tx: { output: (label: string) => Data }) =>
          con(0, [tx.output("obligation"), con(0, [ref.txHash, ref.outputIndex])]),
        exUnits: o.ex,
      },
      assets: { [name]: 1n },
    }),
    output({
      label: "obligation",
      address: d.obligationAddress,
      value: { lovelace: 5_000_000n, [d.obligationPolicy + name]: 1n },
      datum: {
        type: "inline",
        data: obligationData({
          debtor: o.debtor,
          creditor: o.creditor,
          amount: o.amount,
          policy: asset.policy,
          name: asset.name,
          due: BigInt(Date.parse("2026-12-31")),
        }),
      },
    }),
  ];
}

function settleRingParts(o: {
  settings: UTxO;
  obligations: UTxO[];
  redeemers?: Data[];
  leg?: { utxo: UTxO; address: string; pay: bigint };
  receipts: { address: string; amount: bigint }[];
  signers: string[];
  withdraw?: boolean;
  burn?: boolean;
  nftTo?: string;
  ex?: { mem: number; steps: number };
}) {
  const withdraw = o.withdraw ?? true;
  const burn = o.burn ?? true;
  const parts: unknown[] = [referenceInput({ utxo: o.settings, label: "settings" })];
  if (withdraw) {
    parts.push(
      withdrawal.plutus({
        script: { code: d.nettingScript, version: "V3" },
        redeemer: { data: con(0, []), exUnits: o.ex },
        amount: 0n,
      }),
    );
  }
  for (const hash of o.signers) parts.push(authorizationParts({ kind: "key", hash }, undefined));
  const burns: Record<string, bigint> = {};
  const nfts: Record<string, bigint> = {};
  o.obligations.forEach((utxo, index) => {
    const name = nftNameOfUtxo(utxo, d.obligationPolicy);
    burns[name] = -1n;
    nfts[d.obligationPolicy + name] = 1n;
    parts.push(
      spend.plutus({
        utxo,
        script: { code: d.obligationScript, version: "V3" },
        redeemer: { data: o.redeemers?.[index] ?? SETTLE, exUnits: o.ex },
        label: "obligation-" + index,
      }),
    );
  });
  if (o.leg) {
    parts.push(spend.pubKey({ utxo: o.leg.utxo, label: "debtor" }));
    const change = quantityOf(o.leg.utxo, MOCK) - o.leg.pay;
    const back: Record<string, bigint> = { lovelace: quantityOf(o.leg.utxo, "lovelace") };
    if (change > 0n) back[MOCK] = change;
    parts.push(output({ address: o.leg.address, value: back, label: "debtor-change" }));
  }
  if (burn) {
    parts.push(
      mint.plutus({
        script: { code: d.obligationScript, version: "V3" },
        redeemer: { data: BURN, exUnits: o.ex },
        assets: burns,
      }),
    );
  } else if (o.nftTo) {
    parts.push(output({ address: o.nftTo, value: { lovelace: 3_000_000n, ...nfts }, label: "kept-nfts" }));
  }
  for (const receipt of o.receipts) {
    if (receipt.amount <= 0n) continue;
    parts.push(
      output({
        address: receipt.address,
        value: { lovelace: 3_000_000n, [MOCK]: receipt.amount },
        label: "receipt",
      }),
    );
  }
  return parts;
}

type LiveMandate = {
  code: string;
  hash: string;
  address: string;
  utxo: UTxO;
  terms: MandateTerms;
};

function mandateMoveParts(o: {
  m: LiveMandate;
  redeemer: Data;
  next: MandateTerms;
  move: bigint;
  to: string;
  signer: string;
  until: number;
  collateralUtxo: UTxO;
  ex?: { mem: number; steps: number };
}) {
  const nft = o.m.hash + MANDATE_TOKEN_NAME;
  const hold = quantityOf(o.m.utxo, MOCK);
  const keep: Record<string, bigint> = { lovelace: quantityOf(o.m.utxo, "lovelace"), [nft]: 1n };
  if (hold - o.move > 0n) keep[MOCK] = hold - o.move;
  const parts: unknown[] = [
    validity({ from: Date.now() - 120_000, until: o.until }),
    authorizationParts({ kind: "key", hash: o.signer }, undefined),
    collateral({ utxo: o.collateralUtxo }),
    spend.plutus({
      utxo: o.m.utxo,
      script: { code: o.m.code, version: "V3" },
      redeemer: { data: o.redeemer, exUnits: o.ex },
      label: "mandate",
    }),
    output({
      address: o.m.address,
      value: keep,
      datum: { type: "inline" as const, data: mandateData(o.next) },
      label: "mandate-next",
    }),
  ];
  if (o.move > 0n) {
    parts.push(output({ address: o.to, value: { lovelace: 2_000_000n, [MOCK]: o.move }, label: "moved" }));
  }
  return parts;
}

// ------------------------------------------------------------------------ run

async function main() {
  const started = new Date().toISOString();
  console.log("Fluuix Topologies — adversarial proof on PREPROD (testnet, mock token, synthetic data)");
  const deployer = await walletFrom(provider, env.mnemonic, 0);
  const deployerAddress = await deployer.getChangeAddress();
  if (keyCredential(deployerAddress).hash !== d.operatorHash) {
    throw new Error("MNEMONIC is not the preprod operator; it cannot mint the mock token");
  }
  scriptNames[d.obligationPolicy] = "obligation";
  scriptNames[d.nettingHash] = "netting";
  scriptNames[d.mockPolicy] = "mock_stablecoin";
  scriptNames[d.settingsPolicy] = "settings_typed";
  repliesDir = resolve(repo, "security", "node-replies");
  mkdirSync(repliesDir, { recursive: true });
  const settingsUtxos = await provider.fetchUTxOs(record.settingsTx);
  const settings = settingsUtxos.find((utxo) => outputAddress(utxo) === d.settingsAddress);
  if (!settings) throw new Error("Settings UTxO not found");

  // Synthetic companies: alfa owes beta, beta owes gamma, gamma owes alfa.
  // mallory is a third party with mock tokens and no rights; owner/agent run a mandate.
  const ids = ["alfa", "beta", "gamma", "mallory", "owner", "agent"] as const;
  const actors: Record<string, Actor> = {};
  for (const id of ids) actors[id] = await brew(id);
  const { alfa, beta, gamma, mallory, owner, agent } = actors as Record<(typeof ids)[number], Actor>;
  const runDir = resolve(here, "..", ".attack-runs");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    resolve(runDir, started.replace(/[:.]/g, "-") + ".secret.json"),
    JSON.stringify(Object.values(actors).map((a) => ({ id: a.id, address: a.address, words: a.words.join(" ") })), null, 2),
    { mode: 0o600 },
  );

  partial = () => writeReport(started, record, "(run stopped early)", actors);

  console.log("\n1. Honest setup");
  await submitHonest(
    "fund",
    Object.values(actors).flatMap((a) => [
      output({ address: a.address, value: { lovelace: 25_000_000n } }),
      output({ address: a.address, value: { lovelace: 10_000_000n } }),
      // The agent's honest move sends its fee change to the mandate script, so it needs a spare.
      ...(a.id === "agent" ? [output({ address: a.address, value: { lovelace: 25_000_000n } })] : []),
    ]),
    deployer,
    [deployer],
  );
  await submitHonest(
    "mint-mock",
    [
      authorizationParts({ kind: "key", hash: d.operatorHash }, undefined),
      mint.plutus({
        script: { code: d.mockScript, version: "V3" },
        redeemer: { data: con(0, []) },
        assets: { [d.mockTokenName]: 2_000n },
      }),
      output({ address: alfa.address, value: { lovelace: 5_000_000n, [MOCK]: 1_000n } }),
      output({ address: mallory.address, value: { lovelace: 5_000_000n, [MOCK]: 1_000n } }),
    ],
    deployer,
    [deployer],
  );

  // Ring: alfa→beta 100, beta→gamma 80, gamma→alfa 70. Nets −30 / +20 / +10.
  const ring = [
    { name: "register-alfa-beta", debtor: alfa, creditor: beta, amount: 100n },
    { name: "register-beta-gamma", debtor: beta, creditor: gamma, amount: 80n },
    { name: "register-gamma-alfa", debtor: gamma, creditor: alfa, amount: 70n },
  ];
  const open: UTxO[] = [];
  for (const item of ring) {
    const seed = pure(await provider.fetchAddressUTxOs(deployerAddress))[0]!;
    const tx = await submitHonest(
      item.name,
      obligationRegisterParts({
        settings,
        seed,
        debtor: keyCredential(item.debtor.address),
        creditor: keyCredential(item.creditor.address),
        amount: item.amount,
        signers: [item.debtor.hash, item.creditor.hash],
      }),
      deployer,
      [deployer, item.debtor.wallet, item.creditor.wallet],
      { canSelect: skip([seed]) },
    );
    const utxos = await outputsOf(tx);
    open.push(utxos.find((utxo) => outputAddress(utxo) === d.obligationAddress)!);
  }
  const registers = ring.map((item) => item.name);

  // A side obligation that both parties cancel: the honest twin of the one-sided cancel.
  {
    const seed = pure(await provider.fetchAddressUTxOs(deployerAddress))[0]!;
    const tx = await submitHonest(
      "register-side-obligation",
      obligationRegisterParts({
        settings,
        seed,
        debtor: keyCredential(alfa.address),
        creditor: keyCredential(beta.address),
        amount: 5n,
        signers: [alfa.hash, beta.hash],
      }),
      deployer,
      [deployer, alfa.wallet, beta.wallet],
      { canSelect: skip([seed]) },
    );
    const side = (await outputsOf(tx)).find((utxo) => outputAddress(utxo) === d.obligationAddress)!;
    await submitHonest(
      "cancel-both-sign",
      settleRingParts({
        settings,
        obligations: [side],
        redeemers: [CANCEL],
        receipts: [],
        signers: [alfa.hash, beta.hash],
        withdraw: false,
      }),
      deployer,
      [deployer, alfa.wallet, beta.wallet],
    );
  }

  console.log("\n2. Attacks against the open ring");
  const alfaMock = (await utxosOf(alfa.address)).find((utxo) => quantityOf(utxo, MOCK) > 0n)!;
  const malloryMock = (await utxosOf(mallory.address)).find((utxo) => quantityOf(utxo, MOCK) > 0n)!;
  const fair = [
    { address: beta.address, amount: 20n },
    { address: gamma.address, amount: 10n },
  ];

  {
    const seed = pure(await utxosOf(beta.address))[0]!;
    await attack({
      id: "A1",
      title: "Creditor registers a debt the debtor never signed (beta claims alfa owes it 1,000)",
      honest: registers,
      enforcedBy: "validators/obligation.ak:110 (is_authorized(datum.debtor)) in mint_one",
      parts: obligationRegisterParts({
        settings,
        seed,
        debtor: keyCredential(alfa.address),
        creditor: keyCredential(beta.address),
        amount: 1_000n,
        signers: [beta.hash],
        ex: budget(1),
      }),
      payer: beta.wallet,
      signers: [beta.wallet],
      extras: { canSelect: skip([seed]) },
    });
  }
  await attack({
    id: "A2",
    title: "Burn the ring without the net debtor's signature (mallory pays the creditors herself)",
    honest: ["settle-ring"],
    enforcedBy: "lib/logic.ak:210-215 (net < 0 needs is_authorized(party)) via validators/netting.ak:32",
    parts: settleRingParts({
      settings,
      obligations: open,
      leg: { utxo: malloryMock, address: mallory.address, pay: 30n },
      receipts: fair,
      signers: [mallory.hash],
      ex: budget(5),
    }),
    payer: mallory.wallet,
    signers: [mallory.wallet],
    extras: { canSelect: skip([malloryMock]) },
  });
  await attack({
    id: "A3",
    title: "Debtor pays less than its net position (29 instead of 30; gamma gets 9 of 10)",
    honest: ["settle-ring"],
    enforcedBy: "lib/logic.ak:216-217 (creditor delta >= min_receipt(net, fee_cap_bps))",
    parts: settleRingParts({
      settings,
      obligations: open,
      leg: { utxo: alfaMock, address: alfa.address, pay: 29n },
      receipts: [
        { address: beta.address, amount: 20n },
        { address: gamma.address, amount: 9n },
      ],
      signers: [alfa.hash],
      ex: budget(5),
    }),
    payer: alfa.wallet,
    signers: [alfa.wallet],
    extras: { canSelect: skip([alfaMock]) },
  });
  await attack({
    id: "A4",
    title: "Partial settlement that drops a ring member (all 3 obligations burned, gamma never paid)",
    honest: ["settle-ring"],
    enforcedBy: "lib/logic.ak:199 + 216-217 (every party in the consumed obligations is checked)",
    parts: settleRingParts({
      settings,
      obligations: open,
      leg: { utxo: alfaMock, address: alfa.address, pay: 20n },
      receipts: [{ address: beta.address, amount: 20n }],
      signers: [alfa.hash],
      ex: budget(5),
    }),
    payer: alfa.wallet,
    signers: [alfa.wallet],
    extras: { canSelect: skip([alfaMock]) },
  });
  await attack({
    id: "A5",
    title: "Settle the ring but keep the obligation NFTs instead of burning them (to replay later)",
    honest: ["settle-ring"],
    enforcedBy: "validators/obligation.ak:123 + 137 (settled → burned: quantity_of(mint) == -1)",
    parts: settleRingParts({
      settings,
      obligations: open,
      leg: { utxo: alfaMock, address: alfa.address, pay: 30n },
      receipts: fair,
      signers: [alfa.hash],
      burn: false,
      nftTo: alfa.address,
      ex: budget(4),
    }),
    payer: alfa.wallet,
    signers: [alfa.wallet],
    extras: { canSelect: skip([alfaMock]) },
  });
  await attack({
    id: "A6",
    title: "Erase a debt without the netting script: spend alfa→beta as Settle and burn it, no withdraw-0",
    honest: ["settle-ring"],
    enforcedBy: "validators/obligation.ak:122-124 (no withdrawal of config.netting → False)",
    parts: settleRingParts({
      settings,
      obligations: [open[0]!],
      receipts: [],
      signers: [alfa.hash],
      withdraw: false,
      ex: budget(2),
    }),
    payer: alfa.wallet,
    signers: [alfa.wallet],
  });
  await attack({
    id: "A7",
    title: "Debtor cancels its own debt alone (Cancel signed by alfa, not by beta)",
    honest: ["cancel-both-sign"],
    enforcedBy: "validators/obligation.ak:65-69 (Cancel needs debtor AND creditor)",
    parts: settleRingParts({
      settings,
      obligations: [open[0]!],
      redeemers: [CANCEL],
      receipts: [],
      signers: [alfa.hash],
      withdraw: false,
      ex: budget(2),
    }),
    payer: alfa.wallet,
    signers: [alfa.wallet],
  });
  {
    const seed = pure(await utxosOf(beta.address))[0]!;
    await attack({
      id: "A8",
      title: "Register an obligation in another asset than Settings allows (both parties sign)",
      honest: registers,
      enforcedBy: "validators/obligation.ak:108 (datum.asset == config.settlement_asset)",
      parts: obligationRegisterParts({
        settings,
        seed,
        debtor: keyCredential(alfa.address),
        creditor: keyCredential(beta.address),
        amount: 100n,
        signers: [alfa.hash, beta.hash],
        asset: { policy: d.mockPolicy, name: "4e4f5045" },
        ex: budget(1),
      }),
      payer: beta.wallet,
      signers: [beta.wallet, alfa.wallet],
      extras: { canSelect: skip([seed]) },
    });
  }
  await attack({
    id: "A9",
    title: "Mint the settlement token without the issuer key (mallory mints 1,000,000 MOCK)",
    honest: ["mint-mock"],
    enforcedBy: "validators/mock_stablecoin.ak:25-26 (new mints need the admin credential)",
    parts: [
      mint.plutus({
        script: { code: d.mockScript, version: "V3" },
        redeemer: { data: con(0, []), exUnits: budget(1) },
        assets: { [d.mockTokenName]: 1_000_000n },
      }),
      output({ address: mallory.address, value: { lovelace: 3_000_000n, [MOCK]: 1_000_000n } }),
    ],
    payer: mallory.wallet,
    signers: [mallory.wallet],
  });

  console.log("\n3. Honest settlement of the ring");
  await submitHonest(
    "settle-ring",
    settleRingParts({
      settings,
      obligations: open,
      leg: { utxo: alfaMock, address: alfa.address, pay: 30n },
      receipts: fair,
      signers: [alfa.hash],
    }),
    deployer,
    [deployer, alfa.wallet],
    { canSelect: skip([alfaMock]) },
  );

  console.log("\n4. Replays after settlement");
  {
    const seed = pure(await utxosOf(beta.address))[0]!;
    const burnedName = nftNameOfUtxo(open[0]!, d.obligationPolicy);
    await attack({
      id: "A10",
      title: "Re-mint the burned alfa→beta obligation NFT from a new seed (both parties sign)",
      honest: ["register-alfa-beta", "settle-ring"],
      enforcedBy: "validators/obligation.ak:87 + 102 (minted_name == blake2b_256(seed))",
      parts: obligationRegisterParts({
        settings,
        seed,
        debtor: keyCredential(alfa.address),
        creditor: keyCredential(beta.address),
        amount: 100n,
        signers: [alfa.hash, beta.hash],
        forceName: burnedName,
        ex: budget(1),
      }),
      payer: beta.wallet,
      signers: [beta.wallet, alfa.wallet],
      extras: { canSelect: skip([seed]) },
    });
  }
  {
    const freshMock = (await utxosOf(alfa.address)).find((utxo) => quantityOf(utxo, MOCK) > 0n)!;
    await attack({
      id: "L1",
      title: "Settle the same ring a second time (spend the already-settled obligation UTxOs)",
      honest: ["settle-ring"],
      enforcedBy: "Cardano ledger (a UTxO is spent once): BadInputsUTxO, before any script runs",
      parts: settleRingParts({
        settings,
        obligations: open,
        leg: { utxo: freshMock, address: alfa.address, pay: 30n },
        receipts: fair,
        signers: [alfa.hash],
        ex: budget(5),
      }),
      payer: alfa.wallet,
      signers: [alfa.wallet],
      extras: { canSelect: skip([freshMock]) },
      expectLedger: true,
    });
  }

  console.log("\n5. Agent mandate (owner key + agent key, mock token on the mandate script)");
  const seed = pure(await provider.fetchAddressUTxOs(deployerAddress))[0]!;
  const compiled = compileMandate(utxoRef(seed), 0);
  scriptNames[compiled.hash] = "agent_mandate";
  const expiry = Date.now() + 3 * 60 * 60 * 1000;
  const terms: MandateTerms = {
    owner: owner.hash,
    agent: agent.hash,
    canSettleNetting: true,
    maxAmountPerTx: 50n,
    maxAmountPerPeriod: 80n,
    periodLength: 0n,
    periodStart: 0n,
    spentInPeriod: 0n,
    allowedScripts: [d.nettingHash],
    expiry: BigInt(expiry),
    revoked: false,
    assetPolicy: d.mockPolicy,
    assetName: d.mockTokenName,
  };
  const openTx = await submitHonest(
    "mandate-open",
    openMandateParts({ deployment: d, mandate: compiled, seed, terms, mockAmount: 200n }),
    deployer,
    [deployer, owner.wallet],
    { canSelect: skip([seed]) },
  );
  const at = async (tx: string) =>
    (await outputsOf(tx)).find(
      (utxo) => outputAddress(utxo) === compiled.address && quantityOf(utxo, compiled.hash + MANDATE_TOKEN_NAME) === 1n,
    )!;
  let mandate: LiveMandate = { ...compiled, utxo: await at(openTx), terms };
  const whitelisted = scriptAddressOf(d.nettingHash);
  const agentUtxos = pure(await utxosOf(agent.address));
  const agentCollateral = agentUtxos[agentUtxos.length - 1]!;
  const agentFees = agentUtxos.filter((utxo) => !sameRef(utxoRef(utxo), utxoRef(agentCollateral)));
  const agentExtras = (): BuildExtras => ({
    changeAddress: compiled.address,
    utxos: agentFees,
    collateralReturn: false,
    topUpCollateral: false,
  });
  const soon = () => Date.now() + 10 * 60 * 1000;

  const capitalTx = await submitHonest(
    "agent-capital-40",
    mandateMoveParts({
      m: mandate,
      redeemer: MandateRedeemer.Capital,
      next: { ...terms, spentInPeriod: 40n },
      move: 40n,
      to: whitelisted,
      signer: agent.hash,
      until: soon(),
      collateralUtxo: agentCollateral,
    }),
    agent.wallet,
    [agent.wallet],
    agentExtras(),
  );
  mandate = { ...mandate, utxo: await at(capitalTx), terms: { ...terms, spentInPeriod: 40n } };
  const after = mandate.terms;
  // Fee inputs of the honest move are spent; reload the agent's key UTxOs.
  const reloaded = pure(await utxosOf(agent.address)).filter(
    (utxo) => !sameRef(utxoRef(utxo), utxoRef(agentCollateral)),
  );
  agentFees.splice(0, agentFees.length, ...reloaded);

  await attack({
    id: "A11",
    title: "Agent pays the mandate's token to its own key address (arbitrary recipient)",
    honest: ["mandate-open", "agent-capital-40"],
    enforcedBy: "lib/mandate.ak:163-172 (destinations_ok: a key output → False) via capital_ok:318",
    parts: mandateMoveParts({
      m: mandate,
      redeemer: MandateRedeemer.Capital,
      next: { ...after, spentInPeriod: 50n },
      move: 10n,
      to: agent.address,
      signer: agent.hash,
      until: soon(),
      collateralUtxo: agentCollateral,
      ex: budget(1),
    }),
    payer: agent.wallet,
    signers: [agent.wallet],
    extras: agentExtras(),
  });
  await attack({
    id: "A12",
    title: "Agent moves 60 to a whitelisted script, over its per-transaction cap of 50",
    honest: ["agent-capital-40"],
    enforcedBy: "lib/mandate.ak:354 (left <= max_amount_per_tx) via capital_ok:319",
    parts: mandateMoveParts({
      m: mandate,
      redeemer: MandateRedeemer.Capital,
      next: { ...after, spentInPeriod: 100n },
      move: 60n,
      to: whitelisted,
      signer: agent.hash,
      until: soon(),
      collateralUtxo: agentCollateral,
      ex: budget(1),
    }),
    payer: agent.wallet,
    signers: [agent.wallet],
    extras: agentExtras(),
  });
  await attack({
    id: "A13",
    title: "Agent moves 45 (within the per-tx cap) but past its period cap: 40 + 45 > 80",
    honest: ["agent-capital-40"],
    enforcedBy: "lib/mandate.ak:355 (already + left <= max_amount_per_period)",
    parts: mandateMoveParts({
      m: mandate,
      redeemer: MandateRedeemer.Capital,
      next: { ...after, spentInPeriod: 85n },
      move: 45n,
      to: whitelisted,
      signer: agent.hash,
      until: soon(),
      collateralUtxo: agentCollateral,
      ex: budget(1),
    }),
    payer: agent.wallet,
    signers: [agent.wallet],
    extras: agentExtras(),
  });
  await attack({
    id: "A14",
    title: "Agent rewrites its own mandate (raises the per-tx cap to 1,000,000) while moving 10",
    honest: ["agent-capital-40"],
    enforcedBy: "lib/mandate.ak:62-75 (terms_unchanged) via capital_ok:317",
    parts: mandateMoveParts({
      m: mandate,
      redeemer: MandateRedeemer.Capital,
      next: { ...after, maxAmountPerTx: 1_000_000n, spentInPeriod: 50n },
      move: 10n,
      to: whitelisted,
      signer: agent.hash,
      until: soon(),
      collateralUtxo: agentCollateral,
      ex: budget(1),
    }),
    payer: agent.wallet,
    signers: [agent.wallet],
    extras: agentExtras(),
  });
  await attack({
    id: "A15",
    title: "Agent acts past the mandate's expiry (validity window ends 10 min after expiry)",
    honest: ["agent-capital-40"],
    enforcedBy: "lib/mandate.ak:79-84 + 98 (before_expiry: upper bound <= expiry) via capital_ok:316",
    parts: mandateMoveParts({
      m: mandate,
      redeemer: MandateRedeemer.Capital,
      next: { ...after, spentInPeriod: 50n },
      move: 10n,
      to: whitelisted,
      signer: agent.hash,
      until: expiry + 10 * 60 * 1000,
      collateralUtxo: agentCollateral,
      ex: budget(1),
    }),
    payer: agent.wallet,
    signers: [agent.wallet],
    extras: agentExtras(),
  });
  await attack({
    id: "A16",
    title: "A stranger (mallory) moves 10 from the mandate to a whitelisted script",
    honest: ["agent-capital-40"],
    enforcedBy: "lib/mandate.ak:256 + 279-281 (agent_or_owner must sign)",
    parts: mandateMoveParts({
      m: mandate,
      redeemer: MandateRedeemer.Capital,
      next: { ...after, spentInPeriod: 50n },
      move: 10n,
      to: whitelisted,
      signer: mallory.hash,
      until: soon(),
      collateralUtxo: pure(await utxosOf(mallory.address)).slice(-1)[0]!,
      ex: budget(1),
    }),
    payer: mallory.wallet,
    signers: [mallory.wallet],
    extras: {
      changeAddress: compiled.address,
      utxos: pure(await utxosOf(mallory.address)).slice(0, 1),
      collateralReturn: false,
      topUpCollateral: false,
    },
  });

  console.log("\n6. Owner revokes; the agent tries again");
  const revokeTx = await submitHonest(
    "owner-revokes",
    [
      authorizationParts({ kind: "key", hash: owner.hash }, undefined),
      spend.plutus({
        utxo: mandate.utxo,
        script: { code: compiled.code, version: "V3" },
        redeemer: { data: MandateRedeemer.Owner },
        label: "mandate",
      }),
      output({
        address: compiled.address,
        value: {
          lovelace: quantityOf(mandate.utxo, "lovelace"),
          [compiled.hash + MANDATE_TOKEN_NAME]: 1n,
          [MOCK]: quantityOf(mandate.utxo, MOCK),
        },
        datum: { type: "inline" as const, data: mandateData({ ...after, revoked: true }) },
      }),
    ],
    owner.wallet,
    [owner.wallet],
  );
  const revoked: LiveMandate = { ...mandate, utxo: await at(revokeTx), terms: { ...after, revoked: true } };
  const refreshed = pure(await utxosOf(agent.address)).filter(
    (utxo) => !sameRef(utxoRef(utxo), utxoRef(agentCollateral)),
  );
  await attack({
    id: "A17",
    title: "Agent moves 10 (inside every cap) after the owner revoked the mandate",
    honest: ["owner-revokes", "agent-capital-40"],
    enforcedBy: "lib/mandate.ak:97-99 (active: !revoked) via capital_ok:316",
    parts: mandateMoveParts({
      m: revoked,
      redeemer: MandateRedeemer.Capital,
      next: { ...revoked.terms, spentInPeriod: 50n },
      move: 10n,
      to: whitelisted,
      signer: agent.hash,
      until: soon(),
      collateralUtxo: agentCollateral,
      ex: budget(1),
    }),
    payer: agent.wallet,
    signers: [agent.wallet],
    extras: { ...agentExtras(), utxos: refreshed },
  });

  writeReport(started, record, compiled.hash, actors);
}

function writeReport(started: string, record: { settingsTx: string }, mandateHash: string, actors: Record<string, Actor>) {
  const scriptRejections = attacks.filter((a) => a.rejected && a.layer === "script").length;
  const scriptAttacks = attacks.filter((a) => a.id.startsWith("A")).length;
  const summary = {
    label: "Cardano PREPROD testnet · mock token (no value) · synthetic companies and amounts",
    startedAt: started,
    finishedAt: new Date().toISOString(),
    deployment: {
      settingsUtxo: record.settingsTx + "#0",
      obligationPolicy: d.obligationPolicy,
      nettingScript: d.nettingHash,
      mockUnit: MOCK,
      mandateScript: mandateHash,
    },
    parties: Object.fromEntries(Object.values(actors).map((a) => [a.id, a.address])),
    honest,
    honestBudgets,
    attackBudget: "each attack splits 13.5M mem / 9.5G steps across its redeemers (no local evaluation)",
    nodeReplies: "security/node-replies/<id>.txt (the node's full reply, script bytes elided)",
    attacks,
    line: scriptRejections + " attacks, " + scriptRejections + " rejections",
    scriptAttacks,
    accepted: attacks.filter((a) => !a.rejected).map((a) => a.id),
  };
  const out = resolve(repo, "security", "preprod-attacks.json");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    JSON.stringify(summary, (_key, value) => (typeof value === "bigint" ? value.toString() : value), 2) + "\n",
  );
  console.log("\n" + summary.line + " (script level) · ledger-level: " + attacks.filter((a) => a.layer === "ledger").length);
  if (summary.accepted.length > 0) {
    console.log("ACCEPTED (vulnerability): " + summary.accepted.join(", "));
    process.exitCode = 1;
  }
  console.log("Wrote " + out);
}

let partial: (() => void) | null = null;

function scriptAddressOf(hash: string): string {
  // Enterprise script address on testnet for a payment script hash.
  return addressFromScriptHash(hash);
}

function addressFromScriptHash(hash: string): string {
  return serializeAddressObj(scriptAddress(hash), 0);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  if (partial && attacks.length > 0) {
    console.error("Writing the partial report before exiting.");
    partial();
  }
  process.exit(1);
});
