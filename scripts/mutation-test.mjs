#!/usr/bin/env node
// Mutation testing for the netting and mandate rules (post-submission tooling).
//
// Each mutation weakens one rule in on-chain/lib/logic.ak or on-chain/lib/mandate.ak.
// The script copies on-chain/ to a temp dir, applies one mutation at a time,
// runs "aiken check", and expects at least one test to go red ("killed").
// A surviving mutation means no test notices that rule being removed.
//
// Usage: just mutation-test   (or: node scripts/mutation-test.mjs [filter])
// Needs aiken v1.1.24 on PATH. Never touches the real on-chain/ sources.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const onChain = join(root, "on-chain");

// [id, file, from, to, rule]
const MUTATIONS = [
  ["N1", "lib/logic.ak", "delta >= net && is_authorized(", "delta >= net - 1 && is_authorized(", "net debtor pays at most |net|"],
  ["N2", "lib/logic.ak", "delta >= min_receipt(net, config.fee_cap_bps)", "delta >= min_receipt(net, config.fee_cap_bps) - 1", "creditor receives at least net minus fee cap"],
  ["N3", "lib/logic.ak", "delta >= net && is_authorized(\n      party,\n      self.extra_signatories,\n      self.withdrawals,\n    )", "delta >= net", "net debtor must authorize"],
  ["N4", "lib/logic.ak", "ok: acc.ok && burned && no_custody && shaped,", "ok: acc.ok && no_custody && shaped,", "settled obligation NFTs burn"],
  ["N5", "lib/logic.ak", "ok: acc.ok && burned && no_custody && shaped,", "ok: acc.ok && burned && shaped,", "obligation UTxO holds no settlement asset"],
  ["N6", "lib/logic.ak", "    names_unique,\n", "", "each obligation NFT counted once"],
  ["N7", "lib/logic.ak", "    no_leak,\n", "", "no settlement asset parked at the obligation script"],
  ["N8", "lib/logic.ak", "    asset_untouched,\n", "", "settlement asset not minted in the batch"],
  ["N9", "lib/logic.ak", "    pointed_here,\n", "", "Settings names this netting script"],
  ["N10", "lib/logic.ak", "    withdrawn,\n", "", "netting runs as a 0-lovelace withdrawal"],
  ["N11", "lib/logic.ak", "    list.length(scan.settled) > 0,\n", "", "batch is not empty"],
  ["N12", "lib/logic.ak", "    list.length(nets) <= config.max_parties,\n", "", "party limit"],
  ["N13", "lib/logic.ak", "    bounds,\n", "", "fee cap and party limit within bounds"],
  ["N14", "lib/logic.ak", "is_authorized(datum.debtor, self.extra_signatories, self.withdrawals) && is_authorized(", "is_authorized(datum.debtor, self.extra_signatories, self.withdrawals) || is_authorized(", "cancel needs both parties"],
  ["N15", "lib/logic.ak", "datum.amount > 0 && datum.debtor != datum.creditor && ", "datum.amount > 0 && ", "debtor differs from creditor"],
  ["N16", "lib/logic.ak", "Some(amount) -> amount == 0", "Some(_) -> True", "netting withdrawal amount is zero"],
  ["M1", "lib/mandate.ak", "    left.expiry == right.expiry,\n", "", "agent cannot extend expiry"],
  ["M2", "lib/mandate.ak", "    left.allowed_scripts == right.allowed_scripts,\n", "", "agent cannot edit the allowlist"],
  ["M3", "lib/mandate.ak", "    left.revoked == right.revoked,\n", "", "agent cannot write the revoked flag"],
  ["M4", "lib/mandate.ak", "    left.max_amount_per_tx == right.max_amount_per_tx,\n", "", "agent cannot raise its per-tx cap"],
  ["M5", "lib/mandate.ak", "Finite(end) -> end <= expiry", "Finite(end) -> end <= expiry + 1", "validity window ends by expiry"],
  ["M6", "lib/mandate.ak", "    _ -> False\n  }\n}\n\npub fn lower_bound", "    _ -> True\n  }\n}\n\npub fn lower_bound", "upper validity bound required"],
  ["M7", "lib/mandate.ak", "!mandate.revoked && before_expiry", "before_expiry", "revoked mandate is inactive"],
  ["M8", "lib/mandate.ak", "        VerificationKey(_) -> False\n      }\n    },\n  )\n}\n\npub fn netting_runs", "        VerificationKey(_) -> True\n      }\n    },\n  )\n}\n\npub fn netting_runs", "agent never pays a key address"],
  ["M9", "lib/mandate.ak", "Script(hash) -> hash == policy || list.has(allowed, hash)", "Script(_) -> True", "agent pays only allowlisted scripts"],
  ["M10", "lib/mandate.ak", "amount == 0 && hash != policy && list.has(allowed, hash)", "hash != policy && list.has(allowed, hash)", "netting withdrawal is 0 lovelace"],
  ["M11", "lib/mandate.ak", "amount == 0 && hash != policy && list.has(allowed, hash)", "amount == 0 && hash != policy", "netting script must be allowlisted"],
  ["M12", "lib/mandate.ak", "signed(self, mandate.owner) || signed(self, mandate.agent)", "True", "only owner or agent act"],
  ["M13", "lib/mandate.ak", "    left <= mandate.max_amount_per_tx,\n", "", "per-transaction cap"],
  ["M14", "lib/mandate.ak", "    already + left <= mandate.max_amount_per_period,\n", "", "per-period cap"],
  ["M15", "lib/mandate.ak", "    next.spent_in_period == already + left,\n", "", "spent counter recorded honestly"],
  ["M16", "lib/mandate.ak", "    next.period_start == start,\n", "", "period start not moved by the agent"],
  ["M17", "lib/mandate.ak", "left >= 0 && left == sent_outside(self, policy, asset)", "left >= 0", "tokens that leave arrive somewhere"],
  ["M18", "lib/mandate.ak", " && amount_leaving(self, policy, mandate.asset) == 0", "", "Register moves no metered asset"],
  ["M19", "lib/mandate.ak", "    mandate.spent_in_period == 0,\n", "", "fresh mandate starts at zero spent"],
  ["M20", "lib/mandate.ak", "    qty == 1,\n", "", "exactly one mandate NFT minted"],
  ["M21", "lib/mandate.ak", "let nft_not_minted = quantity_of(self.mint, policy, mandate_name) == 0", "let nft_not_minted = True", "no extra NFT minted on spend"],
  ["M22", "lib/mandate.ak", "amount == 0 && when action is", "when action is", "mandate withdrawal is 0 lovelace"],
  ["M23", "lib/mandate.ak", "    next.spent_in_period == mandate.spent_in_period,\n", "", "Settle leaves the spent counter alone"],
  ["M24", "lib/mandate.ak", "    mandate.can_settle_netting || signed(self, mandate.owner),\n    netting_runs(self, policy, mandate.allowed_scripts),\n  }\n}\n\nfn capital_ok(", "    True,\n    netting_runs(self, policy, mandate.allowed_scripts),\n  }\n}\n\nfn capital_ok(", "can_settle_netting flag enforced"],
  ["M25", "lib/mandate.ak", "Owner -> signed(self, mandate.owner) && nft_stays", "Owner -> nft_stays", "Owner redeemer needs the owner key"],
  ["M26", "lib/mandate.ak", "    seed_spent,\n", "", "mandate mint spends its one-shot seed"],
];

const filter = process.argv[2];
const work = mkdtempSync(join(tmpdir(), "ft-mutation-"));
cpSync(onChain, join(work, "on-chain"), { recursive: true });
const dir = join(work, "on-chain");
const originals = {};

function check() {
  const res = spawnSync("aiken", ["check"], { cwd: dir, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  let json;
  try { json = JSON.parse(res.stdout); } catch { return { compiled: false, failed: [], stderr: res.stderr }; }
  const failed = [];
  for (const m of json.modules ?? []) for (const t of m.tests ?? []) if (t.status !== "pass") failed.push(t.title);
  return { compiled: true, failed, stderr: res.stderr };
}

const baseline = check();
if (!baseline.compiled || baseline.failed.length) {
  console.error("✗ baseline is not green; fix the tests first.", baseline.failed);
  process.exit(2);
}

let killed = 0, survived = 0, broken = 0;
const rows = [];
for (const [id, file, from, to, rule] of MUTATIONS) {
  if (filter && !id.startsWith(filter)) continue;
  const path = join(dir, file);
  originals[file] ??= readFileSync(path, "utf-8");
  const src = originals[file];
  const at = src.indexOf(from);
  if (at < 0) { rows.push([id, "PATTERN NOT FOUND", rule, ""]); broken++; continue; }
  writeFileSync(path, src.slice(0, at) + to + src.slice(at + from.length));
  const res = check();
  writeFileSync(path, src);
  if (!res.compiled) { rows.push([id, "did not compile", rule, ""]); broken++; continue; }
  if (res.failed.length) { killed++; rows.push([id, "killed", rule, res.failed.join(", ")]); }
  else { survived++; rows.push([id, "SURVIVED", rule, ""]); }
}
rmSync(work, { recursive: true, force: true });

for (const [id, status, rule, by] of rows) {
  console.log((status === "killed" ? "✓ " : "✗ ") + id.padEnd(4) + " " + status.padEnd(9) + " " + rule + (by ? "\n        caught by: " + by : ""));
}
console.log("");
console.log("Mutations: " + (killed + survived + broken) + " · killed " + killed + " · survived " + survived + " · broken " + broken);
process.exit(survived || broken ? 1 : 0);
