// CIP-30 browser wallet, for the opt-in hybrid mode (post-submission).
// No keys here and no Mesh: the wallet signs what the server built
// (signTx(tx, true) returns a witness set) and the server submits.

export type Cip30Api = {
  getNetworkId(): Promise<number>;
  getChangeAddress(): Promise<string>;
  signTx(tx: string, partialSign?: boolean): Promise<string>;
};

type Cip30Entry = { name?: string; icon?: string; apiVersion?: string; enable(): Promise<Cip30Api> };

/** window.cardano, read as plain CIP-30 entries (Mesh declares its own type for it). */
const injected = () => ((window as unknown as { cardano?: Record<string, Cip30Entry | undefined> }).cardano ?? {});

export type WalletChoice = { key: string; name: string; icon?: string };

/** Wallets that announce themselves on window.cardano. */
export function availableWallets(): WalletChoice[] {
  const found = injected();
  return Object.entries(found)
    .filter(([, entry]) => entry && typeof entry.enable === "function" && typeof entry.name === "string")
    .map(([key, entry]) => ({ key, name: entry!.name!, icon: entry!.icon }));
}

export type Connected = { key: string; name: string; api: Cip30Api; address: string; networkId: number };

/** Asks the wallet for access. The address stays in the hex form CIP-30 gives; the server converts it. */
export async function connectWallet(key: string): Promise<Connected> {
  const entry = injected()[key];
  if (!entry) throw new Error("wallet not found: " + key);
  const api = await entry.enable();
  const networkId = await api.getNetworkId();
  const address = await api.getChangeAddress();
  return { key, name: entry.name ?? key, api, address, networkId };
}

/** CIP-30 code 2 (UserDeclined) on signTx, as wallets report it. */
export function declined(error: unknown): boolean {
  const code = (error as { code?: number } | null)?.code;
  const info = String((error as { info?: string; message?: string } | null)?.info ?? (error as { message?: string } | null)?.message ?? "");
  return code === 2 || /declin|reject|cancel/i.test(info);
}
