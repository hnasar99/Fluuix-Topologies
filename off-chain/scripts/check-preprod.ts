// Provenance check for the preprod deployment (post-submission tooling).
//
// Recompiles every validator from this checkout (the bundled blueprint, built
// by "aiken build"), applies the same parameters the deployment used, and
// compares the resulting script hashes and addresses with:
//   1. the deployment recorded in frontend/public/preprod.json (the judged mock-token
//      deployment) and, when present, frontend/public/preprod-tusdm.json (the
//      post-deadline deployment that settles in Moneta's tUSDM), and
//   2. the script bytes the chain itself holds, read from the public Koios
//      preprod API (no key, no wallet, no secrets).
// The one-shot seeds (Settings and each mandate) are not secrets: they are the
// inputs of the transactions that minted the NFTs, read from the same API.
//
// For each deployment it also reads the Settings datum from the chain and checks
// that the settlement asset, fee cap, party limit and netting hash it holds are the
// recorded ones: the asset is not a parameter of any script, only of that datum.
//
// Usage: just check-preprod   (or: cd off-chain && npx tsx scripts/check-preprod.ts)
// Exit code 0 only when every hash matches. KOIOS_URL overrides the endpoint.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";

import { compileMandate } from "../src/mandate.js";
import { compileScripts } from "../src/protocol.js";

const KOIOS = (process.env.KOIOS_URL ?? "https://preprod.koios.rest/api/v1").replace(/\/$/, "");
const publicDir = resolve(import.meta.dirname, "../../frontend/public");
const RECORDS = [
  { label: "preprod.json (mock token, judged)", path: resolve(publicDir, "preprod.json"), required: true },
  { label: "preprod-tusdm.json (tUSDM, post-deadline)", path: resolve(publicDir, "preprod-tusdm.json"), required: false },
];

// The deployed preprod addresses the README and the pitch cite.
const PUBLISHED_MANDATES: Record<string, string> = {
  andes: "addr_test1wzuhyzuvkzh4zfrlvpcv29y7tjklwdx07kryav3ewg0reaql487j0",
  sur: "addr_test1wqvpqgm4flfer7kclvfdjf79gv58pztxph23lxvqz6veh8qrrakm2",
  pampeana: "addr_test1wpxn6ahf9m535c3dm9yg3h6atkflaqm5aumysj7nvkya3gcgx05va",
};

async function koios(path: string, body: unknown): Promise<any[]> {
  const res = await fetch(KOIOS + path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error("Koios " + path + ": HTTP " + res.status);
  return (await res.json()) as any[];
}

/** Strip one CBOR byte-string header (Mesh keeps applied scripts double-wrapped). */
function unwrapCbor(hex: string): string {
  const b = hexToBytes(hex);
  const major = b[0] >> 5;
  if (major !== 2) return hex;
  const info = b[0] & 0x1f;
  const skip = info < 24 ? 1 : info === 24 ? 2 : info === 25 ? 3 : info === 26 ? 5 : 9;
  return bytesToHex(b.slice(skip));
}

/** Plutus V3 script hash: blake2b-224 over 0x03 || flat-in-CBOR bytes. */
function v3Hash(singleWrapped: string): string {
  const body = hexToBytes(singleWrapped);
  const tagged = new Uint8Array(body.length + 1);
  tagged[0] = 0x03;
  tagged.set(body, 1);
  return bytesToHex(blake2b(tagged, { dkLen: 28 }));
}

/** The hash of a Mesh-format (double-wrapped) code string, computed independently. */
const meshHash = (code: string) => v3Hash(unwrapCbor(code));

type Row = { item: string; recompiled: string; recorded: string; onChain: string; ok: boolean };
const short = (h: string) => (h ? h.slice(0, 16) + "…" : "-");

async function onChainBytes(hashes: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const info = await koios("/script_info", { _script_hashes: hashes });
  for (const s of info) if (s.bytes) out.set(s.script_hash, s.bytes);
  return out;
}

async function txInputs(txHash: string): Promise<{ txHash: string; outputIndex: number }[]> {
  const [tx] = await koios("/tx_info", { _tx_hashes: [txHash], _inputs: true });
  return (tx?.inputs ?? []).map((i: any) => ({ txHash: i.tx_hash, outputIndex: i.tx_index }));
}

/** The Settings datum the chain holds, as plain fields. */
async function onChainSettings(settingsTx: string, settingsAddress: string) {
  // Koios fills inline_datum.value only when assets and scripts are asked for as well.
  const [tx] = await koios("/tx_info", { _tx_hashes: [settingsTx], _inputs: true, _assets: true, _scripts: true });
  const out = (tx?.outputs ?? []).find((o: any) => o.payment_addr?.bech32 === settingsAddress);
  const config = out?.inline_datum?.value?.fields?.[0]?.fields?.[0]?.fields;
  if (!config) return null;
  return {
    policy: config[0].fields[0].bytes as string,
    name: config[0].fields[1].bytes as string,
    feeCapBps: Number(config[1].int),
    maxParties: Number(config[3].int),
    nettingHash: config[4].fields[0].bytes as string,
  };
}

async function checkRecord(label: string, recordPath: string): Promise<boolean> {
  const rows: Row[] = [];
  const record = JSON.parse(readFileSync(recordPath, "utf-8"));
  const dep = record.deployment;
  const external = dep.mockScript === "";
  const settlementAsset = external ? { policy: dep.mockPolicy, name: dep.mockTokenName, ticker: dep.settlementTicker, decimals: dep.settlementDecimals } : undefined;
  // --- Settings, obligation, netting, mock: one seed (the Settings one-shot) ---
  const settingsInputs = await txInputs(record.settingsTx);
  const operator = { kind: "key" as const, hash: dep.operatorHash };
  let built: ReturnType<typeof compileScripts> | undefined;
  for (const seed of settingsInputs) {
    const candidate = compileScripts(seed, operator, dep.operatorAddress, 0, {
      feeCapBps: dep.feeCapBps,
      maxParties: dep.maxParties,
      settlementAsset,
    });
    if (candidate.deployment.settingsPolicy === dep.settingsPolicy) built = candidate;
  }
  // Fall back to the first input so the table still shows what this code compiles to.
  built ??= compileScripts(settingsInputs[0], operator, dep.operatorAddress, 0, {
    feeCapBps: dep.feeCapBps,
    maxParties: dep.maxParties,
    settlementAsset,
  });
  const d = built.deployment;

  // --- Mandates: seed = an input of the tx that created each mandate script ---
  const mandateInfo = await koios("/script_info", {
    _script_hashes: record.mandates.map((m: any) => m.hash),
  });
  const mandates: { id: string; hash: string; address: string; code: string }[] = [];
  for (const m of record.mandates) {
    const creation = mandateInfo.find((s: any) => s.script_hash === m.hash)?.creation_tx_hash;
    const candidates = creation ? await txInputs(creation) : [];
    let found = candidates.map((seed) => compileMandate(seed, 0)).find((c) => c.hash === m.hash);
    found ??= candidates[0] ? compileMandate(candidates[0], 0) : undefined;
    mandates.push({ id: m.id, hash: found?.hash ?? "", address: found?.address ?? "", code: found?.code ?? "" });
  }

  const chain = await onChainBytes([
    d.settingsPolicy, d.obligationPolicy, d.nettingHash, ...(external ? [] : [d.mockPolicy]),
    ...mandates.map((m) => m.hash),
  ].filter(Boolean));

  const check = (item: string, code: string, hash: string, recorded: string) => {
    const bytes = chain.get(hash);
    const onChain = bytes ? v3Hash(bytes) : "";
    const ok = meshHash(code) === hash && hash === recorded && (!bytes || onChain === hash);
    rows.push({ item, recompiled: hash, recorded, onChain: bytes ? onChain : "(not witnessed on chain yet)", ok });
  };
  check("settings (ContractsLibrary settings_typed)", d.settingsScript, d.settingsPolicy, dep.settingsPolicy);
  check("obligation", d.obligationScript, d.obligationPolicy, dep.obligationPolicy);
  check("netting (withdraw-0)", d.nettingScript, d.nettingHash, dep.nettingHash);
  if (!external) check("mock_stablecoin", d.mockScript, d.mockPolicy, dep.mockPolicy);
  for (const m of mandates) {
    const rec = record.mandates.find((r: any) => r.id === m.id);
    check("agent_mandate · " + m.id, m.code, m.hash, rec.hash);
  }

  const judged = !external;
  const addr = [
    ["settings address", d.settingsAddress, dep.settingsAddress],
    ["obligation address", d.obligationAddress, dep.obligationAddress],
    ...mandates.map((m) => ["mandate address · " + m.id, m.address, (judged ? PUBLISHED_MANDATES[m.id] : undefined) ?? record.mandates.find((r: any) => r.id === m.id).address]),
  ];

  // --- The Settings datum on chain: asset, fee cap, party limit, netting script ---
  const settings = await onChainSettings(record.settingsTx, dep.settingsAddress);
  const settingsChecks: [string, string, string][] = settings
    ? [
        ["Settings datum · settlement asset", settings.policy + settings.name, dep.mockPolicy + dep.mockTokenName],
        ["Settings datum · fee cap (bps)", String(settings.feeCapBps), String(dep.feeCapBps)],
        ["Settings datum · party limit", String(settings.maxParties), String(dep.maxParties)],
        ["Settings datum · netting script", settings.nettingHash, dep.nettingHash],
      ]
    : [["Settings datum on chain", "(not readable)", "(expected an inline datum)"]];

  console.log("Provenance check · preprod · " + label + " · " + KOIOS);
  console.log("");
  for (const r of rows) {
    console.log((r.ok ? "✓ " : "✗ ") + r.item.padEnd(44) + " recompiled " + short(r.recompiled) + "  recorded " + short(r.recorded) + "  chain " + (r.onChain.startsWith("(") ? r.onChain : short(r.onChain)));
  }
  let addrOk = true;
  for (const [name, mine, theirs] of addr) {
    const ok = mine === theirs;
    addrOk &&= ok;
    console.log((ok ? "✓ " : "✗ ") + name.padEnd(44) + " " + mine);
  }
  let settingsOk = true;
  for (const [name, onChain, recorded] of settingsChecks) {
    const ok = onChain === recorded && !onChain.startsWith("(");
    settingsOk &&= ok;
    console.log((ok ? "✓ " : "✗ ") + name.padEnd(44) + " " + (onChain.length > 60 ? short(onChain) : onChain));
  }
  if (external) console.log("  (settlement asset " + dep.settlementTicker + " is an existing token: no script of ours mints it)");
  const allOk = rows.every((r) => r.ok) && addrOk && settingsOk;
  console.log("");
  console.log(allOk
    ? "✓ " + label + ": this checkout compiles to exactly the scripts deployed on preprod, and Settings holds the recorded asset."
    : "✗ " + label + ": mismatch with the chain (see ✗ rows).");
  console.log("");
  return allOk;
}

async function main() {
  let all = true;
  for (const item of RECORDS) {
    if (!existsSync(item.path)) {
      if (item.required) throw new Error("missing " + item.path);
      continue;
    }
    all = (await checkRecord(item.label, item.path)) && all;
  }
  console.log(all ? "✓ Every recorded deployment matches the chain." : "✗ At least one deployment does not match the chain.");
  process.exit(all ? 0 : 1);
}

main().catch((err) => {
  console.error("✗ check-preprod failed: " + (err instanceof Error ? err.message : String(err)));
  process.exit(2);
});
