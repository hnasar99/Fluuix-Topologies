// Attention-queue commands for the demo mandates (preprod, mock token).
//
//   npx tsx src/amendCli.ts show
//   npx tsx src/amendCli.ts check  <source> <total> <to>[:pct] ...       pre-flight only, no tx
//   npx tsx src/amendCli.ts amend  <mandate> [--per-tx N] [--per-period N] [--period none|1h|1d|7d|30d]
//                                  [--add <id>] [--remove <id>] [--expiry ISO] [--revoke|--unrevoke]
//                                  [--reset-period] [--template supplier|intragroup|thirdparty|defaults] [--dry]
//   npx tsx src/amendCli.ts rerun  <source> <total> <to>[:pct] ...       re-check, then submit the Capital move
//   npx tsx src/amendCli.ts restore [andes sur pampeana]                 back to the demo defaults
//
// Env: BLOCKFROST_URL, BLOCKFROST_PROJECT_ID. The owner keys are the published demo wallets.
import { TxBuilder, resolvePaymentKeyHash } from "@meshsdk/core";

import pre from "../../frontend/public/preprod.json" with { type: "json" };
import { amendMandate, planAmendment } from "./amend.js";
import { classifyMove, diffTerms, HOUR, DAY, reason, templateChange, type AmendChange, type TemplateId } from "./attention.js";
import { distributeCapital, loadMandate, planCapital } from "./capital.js";
import { demoWallet } from "./executor.js";
import { openBlockfrost } from "./protocol.js";

const [command, ...args] = process.argv.slice(2);
const provider = openBlockfrost(process.env.BLOCKFROST_URL!, process.env.BLOCKFROST_PROJECT_ID!);
const builder = new TxBuilder({ network: "preprod", provider, submitter: provider });
const unit = pre.deployment.mockPolicy + pre.deployment.mockTokenName;
const records = pre.mandates;
const nettingHash = pre.deployment.nettingHash;
const policy = { allowedHashes: records.map((m) => m.hash), nettingHash };
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const record = (id: string) => {
  const found = records.find((m) => m.id === id);
  if (!found) throw new Error("unknown mandate " + id);
  return found;
};
const nameOf = (hash: string) => records.find((m) => m.hash === hash)?.id ?? (hash === nettingHash ? "netting" : hash.slice(0, 8));
const PERIOD: Record<string, number> = { none: 0, "1h": HOUR, "1d": DAY, "7d": 7 * DAY, "30d": 30 * DAY };

async function live() {
  return Promise.all(records.map(async (r) => {
    const m = await loadMandate(provider, r, unit);
    return { id: r.id, hash: r.hash, terms: m.terms, hold: m.hold };
  }));
}

function parseMove(rest: string[]) {
  const [source, total, ...targets] = rest;
  const split = targets.map((item) => {
    const [to, pct] = item.split(":");
    return { to: to!, pct: pct ? Number(pct) : Math.floor(100 / targets.length) };
  });
  const sum = split.reduce((a, b) => a + b.pct, 0);
  if (split.length) split[split.length - 1]!.pct += 100 - sum;
  return { source: source!, total: Number(total), split };
}

async function sign(id: string, change: AmendChange, dry: boolean) {
  const r = record(id);
  const m = await loadMandate(provider, r, unit);
  const { next, problems } = planAmendment(r, m.terms, change, policy, Date.now());
  console.log(id, diffTerms(m.terms, next, nameOf).map((d) => d.field + ": " + d.from + " -> " + d.to).join(" | ") || "(no change)");
  if (problems.length) throw new Error("refused: " + problems.join("; "));
  if (dry) return;
  const owner = await demoWallet(provider, id);
  const ownerHash = resolvePaymentKeyHash(await owner.getChangeAddress());
  const out = await amendMandate({ builder, provider, record: r, unit, change, policy, owner, ownerHash });
  console.log("AMENDED", id, out.txHash);
}

if (command === "show") {
  for (const m of await live()) {
    const t = m.terms;
    console.log(m.id, "perTx", t.maxAmountPerTx, "period", t.spentInPeriod + "/" + t.maxAmountPerPeriod, "len", Number(t.periodLength) / HOUR + "h", "allow", t.allowedScripts.map(nameOf).join(","), "expiry", new Date(Number(t.expiry)).toISOString(), "revoked", t.revoked, "hold", m.hold);
  }
} else if (command === "check" || command === "rerun") {
  const move = parseMove(args);
  const state = await live();
  const rejections = classifyMove(state, records, move, Date.now());
  for (const r of rejections) console.log("REJECTED", r.code, "-", reason(r.code).en.label, "(" + r.detail + ") fix:", reason(r.code).en.fix);
  if (!rejections.length) console.log("OK: agent_mandate would accept", JSON.stringify(move));
  if (command === "rerun") {
    if (rejections.length) process.exit(2);
    const source = await loadMandate(provider, record(move.source), unit);
    const destinations = await Promise.all(move.split.map((leg) => loadMandate(provider, record(leg.to), unit)));
    const plan = planCapital({ source, all: records, total: BigInt(move.total), split: move.split, now: Date.now(), lang: "en" });
    const signer = await demoWallet(provider, move.source);
    const signerHash = resolvePaymentKeyHash(await signer.getChangeAddress());
    const hash = await distributeCapital({ builder, provider, deployment: pre.deployment as never, signer, signerHash, source, destinations, plan });
    console.log("CAPITAL", move.source, move.total, hash);
  }
} else if (command === "amend") {
  const id = args[0]!;
  const dry = args.includes("--dry");
  const template = flag("--template") as TemplateId | undefined;
  let change: AmendChange;
  if (template) {
    const m = await loadMandate(provider, record(id), unit);
    change = templateChange(template, {
      perTx: flag("--per-tx") ? Number(flag("--per-tx")) : undefined,
      perPeriod: flag("--per-period") ? Number(flag("--per-period")) : undefined,
      periodLength: flag("--period") ? PERIOD[flag("--period")!] : undefined,
    }, { self: id, mandates: records, nettingHash, now: Date.now(), currentExpiry: m.terms.expiry });
  } else {
    change = {};
    if (flag("--per-tx")) change.maxPerTx = Number(flag("--per-tx"));
    if (flag("--per-period")) change.maxPerPeriod = Number(flag("--per-period"));
    if (flag("--period")) change.periodLength = PERIOD[flag("--period")!];
    if (flag("--add")) change.addScripts = [record(flag("--add")!).hash];
    if (flag("--remove")) change.removeScripts = [record(flag("--remove")!).hash];
    if (flag("--expiry")) change.expiry = Date.parse(flag("--expiry")!);
    if (args.includes("--revoke")) change.revoked = true;
    if (args.includes("--unrevoke")) change.revoked = false;
    if (args.includes("--reset-period")) change.resetPeriod = true;
  }
  await sign(id, change, dry);
} else if (command === "restore") {
  const ids = args.filter((a) => records.some((m) => m.id === a));
  for (const id of ids.length ? ids : records.map((m) => m.id)) {
    const m = await loadMandate(provider, record(id), unit);
    await sign(id, templateChange("defaults", {}, { self: id, mandates: records, nettingHash, now: Date.now(), currentExpiry: m.terms.expiry }), args.includes("--dry"));
  }
} else {
  console.log("commands: show | check | amend | rerun | restore (see the header of src/amendCli.ts)");
}
