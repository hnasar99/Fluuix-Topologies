import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  customNetwork,
  MeshWallet,
  TxBuilder,
  YaciProvider,
  type BlockfrostProvider,
  type NetworkInput,
} from "@meshsdk/core";

import { openBlockfrost, type SettlementAsset } from "./protocol.js";

// Node-only helpers. A browser bundle must not import this file: dotenv pulls
// in node:fs. The Radar imports ./protocol and ./chain, which stay browser-safe.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

export type ChainProvider = BlockfrostProvider | YaciProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; url: string; projectId?: string };

export type AppEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
};

export type EnvResult = { ok: true; env: AppEnv } | { ok: false; missing: string[] };

/**
 * Connection order: INDEXER_URL (local devnet), then BLOCKFROST_URL, then
 * BLOCKFROST_PROJECT_ID, then DEMETER_API_KEY. MNEMONIC is always required
 * to sign. Real keys stay in the environment.
 */
export function loadEnv(envFiles = ["../.env", ".env.local", ".env"]): EnvResult {
  for (const path of envFiles) {
    if (!existsSync(path)) continue;
    // .env.local holds the machine's network and keys, and wins over the shared file.
    loadDotenv({ path, override: path.endsWith(".env.local") });
  }

  const network = (process.env.CARDANO_NETWORK ?? "preview") as Network;
  const mnemonicRaw = process.env.MNEMONIC ?? "";
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
  const blockfrostUrl = (process.env.BLOCKFROST_URL ?? "").trim();
  const projectId = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();
  const demeterKey = (process.env.DEMETER_API_KEY ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS)) missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");

  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else if (blockfrostUrl) {
    provider = { kind: "blockfrost", url: blockfrostUrl, projectId: projectId || undefined };
  } else if (projectId) {
    provider = { kind: "blockfrost", url: projectId };
  } else if (demeterKey) {
    provider = {
      kind: "blockfrost",
      url: demeterUrl(network in NETWORK_IDS ? network : "preview", demeterKey),
    };
  } else {
    missing.push("BLOCKFROST_URL or BLOCKFROST_PROJECT_ID (or INDEXER_URL for a devnet)");
    provider = { kind: "blockfrost", url: "" };
  }

  if (!mnemonicRaw.trim()) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw.trim().split(/\s+/),
    },
  };
}

/**
 * The settlement asset a deployment should use, from SETTLEMENT_POLICY and
 * SETTLEMENT_ASSET_NAME (hex), with SETTLEMENT_TICKER and SETTLEMENT_DECIMALS
 * for display. Returns undefined when neither is set: the deployment then
 * mints and settles its own mock token, as the judged one does.
 */
export function settlementAssetFromEnv(env: Record<string, string | undefined>): SettlementAsset | undefined {
  const policy = (env.SETTLEMENT_POLICY ?? "").trim().toLowerCase();
  const name = (env.SETTLEMENT_ASSET_NAME ?? "").trim().toLowerCase();
  if (!policy && !name) return undefined;
  if (!/^[0-9a-f]{56}$/.test(policy)) throw new Error("SETTLEMENT_POLICY must be a 56-character hex policy id");
  if (!/^([0-9a-f]{2}){0,32}$/.test(name)) throw new Error("SETTLEMENT_ASSET_NAME must be hex, at most 32 bytes");
  const decimals = Number(env.SETTLEMENT_DECIMALS ?? "0");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error("SETTLEMENT_DECIMALS must be an integer from 0 to 18");
  return { policy, name, ticker: (env.SETTLEMENT_TICKER ?? "").trim() || undefined, decimals };
}

export function createProvider(config: ProviderConfig): ChainProvider {
  if (config.kind === "yaci") {
    return config.adminUrl ? new YaciProvider(config.url, config.adminUrl) : new YaciProvider(config.url);
  }
  return openBlockfrost(config.url, config.projectId);
}

export async function resolveNetwork(env: AppEnv, provider: ChainProvider): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // Yaci Store has no genesis endpoint. One-second slots are the devnet default.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

export async function walletFrom(provider: ChainProvider, words: string[], networkId: 0 | 1) {
  const wallet = new MeshWallet({
    networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet;
}

export async function openChain(env: AppEnv) {
  const provider = createProvider(env.provider);
  const network = await resolveNetwork(env, provider);
  const builder = new TxBuilder({ network, provider, submitter: provider });
  const wallet = await walletFrom(provider, env.mnemonic, env.networkId);
  return { provider, network, builder, wallet, env };
}

export async function topupOnDevnet(provider: ChainProvider, address: string, ada: string): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
