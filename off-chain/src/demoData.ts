// Synthetic books for the Radar. Nothing here is a real company or a real balance.
// Amounts are whole units of the mock token.

export type Company = {
  id: string;
  name: string;
  cash: number;
};

export type Obligation = {
  debtor: string;
  creditor: string;
  amount: number;
  /** ISO date, YYYY-MM-DD. The Radar shows it; settlement does not enforce it. */
  due: string;
};

export const COMPANIES: Company[] = [
  { id: "andes", name: "Andes Granos", cash: 4_000_000 },
  { id: "sur", name: "Sur Textil", cash: 500_000 },
  { id: "pampeana", name: "Pampeana Logística", cash: 1_200_000 },
  { id: "litoral", name: "Litoral Aceites", cash: 8_000_000 },
  { id: "cuyo", name: "Cuyo Vidrio", cash: 200_000 },
  { id: "norte", name: "Norte Minera", cash: 3_000_000 },
  { id: "austral", name: "Austral Pesca", cash: 900_000 },
  { id: "centro", name: "Centro Envases", cash: 1_500_000 },
  { id: "patagonia", name: "Patagonia Lanas", cash: 6_000_000 },
  { id: "rio", name: "Río Madera", cash: 400_000 },
  { id: "sierras", name: "Sierras Acero", cash: 2_200_000 },
  { id: "costa", name: "Costa Frío", cash: 700_000 },
];

/**
 * The first three form the ring the demo settles on-chain: gross 25, net 3.
 * The rest is analysis only, until someone registers it.
 */
export const OBLIGATIONS: Obligation[] = [
  { debtor: "andes", creditor: "sur", amount: 10_000_000, due: "2026-12-20" },
  { debtor: "sur", creditor: "pampeana", amount: 8_000_000, due: "2026-12-22" },
  { debtor: "pampeana", creditor: "andes", amount: 7_000_000, due: "2026-12-18" },
  { debtor: "cuyo", creditor: "litoral", amount: 1_500_000, due: "2026-12-28" },
  { debtor: "norte", creditor: "litoral", amount: 2_000_000, due: "2027-01-05" },
  { debtor: "austral", creditor: "litoral", amount: 800_000, due: "2026-12-30" },
  { debtor: "litoral", creditor: "centro", amount: 3_000_000, due: "2027-01-08" },
  { debtor: "centro", creditor: "rio", amount: 900_000, due: "2027-01-12" },
  { debtor: "rio", creditor: "sierras", amount: 600_000, due: "2027-01-15" },
  { debtor: "sierras", creditor: "costa", amount: 1_100_000, due: "2027-01-18" },
  { debtor: "costa", creditor: "patagonia", amount: 400_000, due: "2027-01-20" },
  { debtor: "patagonia", creditor: "cuyo", amount: 2_500_000, due: "2027-01-22" },
  { debtor: "norte", creditor: "austral", amount: 700_000, due: "2026-12-27" },
  { debtor: "sierras", creditor: "andes", amount: 1_200_000, due: "2027-01-09" },
];

/** The ring above, in the same order. This is the batch the button settles. */
export const DEMO_RING: Obligation[] = OBLIGATIONS.slice(0, 3);

/**
 * A ring in the base units of a settlement asset with `decimals` places.
 * The books above are in whole units; the mock token has none, tUSDM has 6.
 * `scale` shrinks the amounts (the Radar book is in millions; a real-asset
 * ring on preprod is in tens).
 */
export function ringInBaseUnits(ring: Obligation[], decimals: number, divisor = 1): Obligation[] {
  const factor = 10n ** BigInt(decimals);
  return ring.map((item) => ({ ...item, amount: Number((BigInt(item.amount) * factor) / BigInt(divisor)) }));
}

export const DEMO_LABEL = "Demo: datos sintéticos, token mock";
