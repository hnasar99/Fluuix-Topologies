// Names of the demo companies, without their keys. Safe for the browser bundle.
// demoWallets.ts holds the same ids with the published testnet mnemonics.

export type DemoName = { id: string; name: string };

export const DEMO_NAMES: DemoName[] = [
  { id: "andes", name: "Andes Granos" },
  { id: "sur", name: "Sur Textil" },
  { id: "pampeana", name: "Pampeana Logística" },
  { id: "litoral", name: "Litoral Aceites" },
  { id: "cuyo", name: "Cuyo Vidrio" },
];
