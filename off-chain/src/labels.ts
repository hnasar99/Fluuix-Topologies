// Who owns an address in the demo, for the eUTXO view. Browser-safe.

import type { Labeler } from "./parallel.js";

type Record_ = {
  deployment: { obligationAddress: string; settingsAddress: string; operatorAddress: string };
  wallets: { id: string; address: string }[];
  mandates: { id: string; address: string }[];
};

/** Maps an address to what it is: a demo wallet, a mandate script, the obligation script, Settings or the operator. */
export function makeLabeler(record: Record_): Labeler {
  const known = new Map<string, { kind: string; label: string }>();
  for (const wallet of record.wallets) known.set(wallet.address, { kind: "wallet", label: wallet.id });
  for (const mandate of record.mandates) known.set(mandate.address, { kind: "mandate", label: mandate.id });
  known.set(record.deployment.obligationAddress, { kind: "obligation", label: "" });
  known.set(record.deployment.settingsAddress, { kind: "settings", label: "" });
  if (!known.has(record.deployment.operatorAddress)) known.set(record.deployment.operatorAddress, { kind: "operator", label: "" });
  return (address) => known.get(address) ?? { kind: "other", label: address.slice(0, 14) + "…" };
}
