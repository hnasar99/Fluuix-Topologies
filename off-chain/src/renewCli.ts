// Renew the three demo mandates (preprod, mock token). Usage:
//   BLOCKFROST_URL=... BLOCKFROST_PROJECT_ID=... npx tsx src/renewCli.ts <expiry ISO> [--dry] [andes sur pampeana]
// The owner keys are the published demo wallets (demoWallets.ts).
import { TxBuilder, resolvePaymentKeyHash } from "@meshsdk/core";

import pre from "../../frontend/public/preprod.json" with { type: "json" };
import { DEMO_WALLETS } from "./demoWallets.js";
import { walletFrom } from "./node.js";
import { openBlockfrost } from "./protocol.js";
import { renewMandate } from "./renew.js";

const args = process.argv.slice(2);
const iso = args.find((item) => /^\d{4}-\d\d-\d\dT/.test(item));
if (!iso) throw new Error("Pass the new expiry as an ISO date, for example 2027-01-31T23:59:00Z");
const expiry = BigInt(Date.parse(iso));
const ids = args.filter((item) => pre.mandates.some((m) => m.id === item));
const provider = openBlockfrost(process.env.BLOCKFROST_URL!, process.env.BLOCKFROST_PROJECT_ID!);
const builder = new TxBuilder({ network: "preprod", provider, submitter: provider });
const unit = pre.deployment.mockPolicy + pre.deployment.mockTokenName;
for (const record of pre.mandates.filter((m) => ids.length === 0 || ids.includes(m.id))) {
  const wallet = DEMO_WALLETS.find((w) => w.id === record.id)!;
  const owner = await walletFrom(provider, wallet.words.split(" "), 0);
  const ownerHash = resolvePaymentKeyHash(await owner.getChangeAddress());
  if (args.includes("--dry")) {
    const { selectRenewInputs, renewedTerms } = await import("./renew.js");
    const inputs = selectRenewInputs(record, await provider.fetchAddressUTxOs(record.address));
    const next = renewedTerms(inputs.terms, expiry);
    console.log(record.id, "would consolidate", inputs.receipts.length, "receipts, skip", inputs.skipped.length, "undatumed; expiry", new Date(Number(inputs.terms.expiry)).toISOString(), "->", new Date(Number(next.expiry)).toISOString());
    continue;
  }
  const result = await renewMandate({ builder, provider, record, unit, expiry, owner, ownerHash });
  console.log("RENEWED", record.id, result.txHash, "receipts", result.consolidated, "skipped", result.skipped);
}
