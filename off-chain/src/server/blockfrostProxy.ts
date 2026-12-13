// Read-only proxy to the Blockfrost-compatible endpoint (Demeter). The key
// stays in a server environment variable; the browser calls /api/bf/<path>.
// Only the paths the dashboard reads are allowed, and only for the demo's own
// addresses, so the proxy is not a free general-purpose Blockfrost key.

import type { PreprodRecord } from "../liveState.js";
import { allow } from "./guards.js";

export const NETTING_STAKE = "stake_test17rlvm8c4u5ye7vf2x3kgzqz30am5ea4wnu48r33j5lw4pkgxq4060";

export type ProxyConfig = {
  upstream: string;
  projectId?: string;
  record: PreprodRecord & { deployment: { settingsAddress?: string } };
  cacheMs?: number;
  perMinute?: number;
  fetchImpl?: typeof fetch;
};

export type ProxyResult = { status: number; headers: Record<string, string>; body: string };

const HEX64 = "[0-9a-f]{64}";
const QUERY_KEYS = new Set(["page", "count", "order"]);

export function makeBlockfrostProxy(config: ProxyConfig) {
  const upstream = config.upstream.trim().replace(/\/$/, "");
  const cacheMs = config.cacheMs ?? 15_000;
  const perMinute = config.perMinute ?? 900;
  const doFetch = config.fetchImpl ?? fetch;
  const d = config.record.deployment as unknown as Record<string, string>;
  const addresses = new Set<string>(
    [
      ...config.record.wallets.map((item) => item.address),
      ...config.record.mandates.map((item) => item.address),
      d.obligationAddress,
      d.settingsAddress,
      d.nettingAddress,
    ].filter((item): item is string => typeof item === "string" && item.startsWith("addr_test1")),
  );
  const rules: RegExp[] = [
    /^\/addresses\/(addr_test1[0-9a-z]+)\/(utxos|transactions)$/,
    new RegExp("^/txs/" + HEX64 + "(/utxos|/redeemers)?$"),
    /^\/accounts\/(stake_test1[0-9a-z]+)\/withdrawals$/,
    /^\/blocks\/latest$/,
    /^\/epochs\/latest\/parameters$/,
    /^\/scripts\/[0-9a-f]{56}(\/cbor|\/json)?$/,
    new RegExp("^/scripts/datum/" + HEX64 + "(/cbor)?$"),
  ];
  const cache = new Map<string, { at: number; result: ProxyResult }>();

  /** null when the path is allowed, else the reason. */
  function refuse(path: string): string | null {
    const rule = rules.find((item) => item.test(path));
    if (!rule) return "path not allowed";
    const address = /^\/addresses\/([^/]+)\//.exec(path)?.[1];
    if (address && !addresses.has(address)) return "address not part of the demo";
    const stake = /^\/accounts\/([^/]+)\//.exec(path)?.[1];
    if (stake && stake !== NETTING_STAKE) return "account not part of the demo";
    return null;
  }

  async function handle(path: string, search: URLSearchParams, ip: string, now = Date.now()): Promise<ProxyResult> {
    const json = (status: number, value: unknown): ProxyResult => ({
      status,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
      body: JSON.stringify(value),
    });
    const clean = "/" + path.replace(/^\/+/, "");
    const reason = refuse(clean);
    if (reason) return json(403, { error: "forbidden", reason });
    if (!allow("bf:" + ip, perMinute, 60_000, now)) return json(429, { error: "rate_limited", retryAfterSeconds: 60 });
    const query = new URLSearchParams();
    for (const [key, value] of search) {
      if (QUERY_KEYS.has(key) && /^[a-z0-9]{1,8}$/i.test(value)) query.set(key, value);
    }
    const qs = query.toString();
    const key = clean + (qs ? "?" + qs : "");
    const hit = cache.get(key);
    if (hit && now - hit.at < cacheMs) return { ...hit.result, headers: { ...hit.result.headers, "x-cache": "hit" } };
    const response = await doFetch(upstream + key, { headers: config.projectId ? { project_id: config.projectId } : {} });
    const body = await response.text();
    const result: ProxyResult = {
      status: response.status,
      headers: {
        "content-type": response.headers.get("content-type") ?? "application/json",
        "cache-control": "public, max-age=" + Math.floor(cacheMs / 1000),
        "x-cache": "miss",
      },
      body,
    };
    if (response.status === 200 || response.status === 404) {
      cache.set(key, { at: now, result });
      if (cache.size > 1000) {
        for (const [name, item] of cache) if (now - item.at >= cacheMs) cache.delete(name);
      }
    }
    return result;
  }

  return { handle, refuse };
}
