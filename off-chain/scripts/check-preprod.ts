// Provenance check for the preprod deployment (post-submission tooling).
//
// Recompiles every validator from this checkout (the bundled blueprint, built
// by "aiken build"), applies the same parameters the deployment used, and
// compares the resulting script hashes and addresses with:
//   1. the deployment recorded in frontend/public/preprod.json, and
//   2. the script bytes the chain itself holds, read from the public Koios
//      preprod API (no key, no wallet, no secrets).
// The one-shot seeds (Settings and each mandate) are not secrets: they are the
// inputs of the transactions that minted the NFTs, read from the same API.
//
// Usage: just check-preprod   (or: cd off-chain && npx tsx scripts/check-preprod.ts)
// Exit code 0 only when every hash matches. KOIOS_URL overrides the endpoint.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";

import { compileMandate } from "../src/mandate.js";
import { compileScripts } from "../src/protocol.js";

const KOIOS = (process.env.KOIOS_URL ?? "https://preprod.koios.rest/api/v1").replace(/\/$/, "");
const recordPath = resolve(import.meta.dirname, "../../frontend/public/preprod.json");
const record = JSON.parse(readFileSync(recordPath, "utf-8"));
const dep = record.deployment;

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
const rows: Row[] = [];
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

async function main() {
  // --- Settings, obligation, netting, mock: one seed (the Settings one-shot) ---
  const settingsInputs = await txInputs(record.settingsTx);
  const operator = { kind: "key" as const, hash: dep.operatorHash };
  let built: ReturnType<typeof compileScripts> | undefined;
  for (const seed of settingsInputs) {
    const candidate = compileScripts(seed, operator, dep.operatorAddress, 0, {
      feeCapBps: dep.feeCapBps,
      maxParties: dep.maxParties,
    });
    if (candidate.deployment.settingsPolicy === dep.settingsPolicy) built = candidate;
  }
  // Fall back to the first input so the table still shows what this code compiles to.
  built ??= compileScripts(settingsInputs[0], operator, dep.operatorAddress, 0, {
    feeCapBps: dep.feeCapBps,
    maxParties: dep.maxParties,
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
    d.settingsPolicy, d.obligationPolicy, d.nettingHash, d.mockPolicy,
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
  check("mock_stablecoin", d.mockScript, d.mockPolicy, dep.mockPolicy);
  for (const m of mandates) {
    const rec = record.mandates.find((r: any) => r.id === m.id);
    check("agent_mandate · " + m.id, m.code, m.hash, rec.hash);
  }

  const addr = [
    ["settings address", d.settingsAddress, dep.settingsAddress],
    ["obligation address", d.obligationAddress, dep.obligationAddress],
    ...mandates.map((m) => ["mandate address · " + m.id, m.address, PUBLISHED_MANDATES[m.id] ?? record.mandates.find((r: any) => r.id === m.id).address]),
  ];

  console.log("Provenance check · preprod · " + KOIOS);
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
  const allOk = rows.every((r) => r.ok) && addrOk;
  console.log("");
  console.log(allOk
    ? "✓ This checkout compiles to exactly the scripts deployed on preprod."
    : "✗ Mismatch: this checkout does not compile to the deployed scripts (see ✗ rows).");
  process.exit(allOk ? 0 : 1);
}

main().catch((err) => {
  console.error("✗ check-preprod failed: " + (err instanceof Error ? err.message : String(err)));
  process.exit(2);
});
