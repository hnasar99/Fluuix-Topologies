// Small guards for the public demo API: per-IP rate limits and the client IP.
// Serverless instances do not share memory, so these limits hold per instance.
// They are a first line only: the daily cap is counted on chain (agentApi.ts),
// and agent_mandate enforces the real caps and allowlist on chain.

type Bucket = number[];
const buckets = new Map<string, Bucket>();

/** true when the call fits: at most `limit` calls per `windowMs` for this key. */
export function allow(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
  const recent = (buckets.get(key) ?? []).filter((at) => now - at < windowMs);
  if (recent.length >= limit) {
    buckets.set(key, recent);
    return false;
  }
  recent.push(now);
  buckets.set(key, recent);
  if (buckets.size > 5000) {
    for (const [name, list] of buckets) if (!list.some((at) => now - at < windowMs)) buckets.delete(name);
  }
  return true;
}

export function resetLimits(): void {
  buckets.clear();
}

export function clientIp(headers: Record<string, string | string[] | undefined>, fallback = "local"): string {
  const pick = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  const forwarded = pick(headers["x-forwarded-for"]);
  if (forwarded) return forwarded.split(",")[0]!.trim();
  return pick(headers["x-real-ip"])?.trim() || fallback;
}

export function envFlag(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

export function envNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
