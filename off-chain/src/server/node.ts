// Node adapters (IncomingMessage / ServerResponse) for the two demo routes.
// Vercel Node functions and the local dev server both call these.

import type { IncomingMessage, ServerResponse } from "node:http";

import type { PreprodRecord } from "../liveState.js";
import { makeAgentApi, type ApiEnv } from "./agentApi.js";
import { makeBlockfrostProxy } from "./blockfrostProxy.js";
import { allow, clientIp } from "./guards.js";

export function blockfrostHandler(record: PreprodRecord, env: ApiEnv) {
  const proxy = makeBlockfrostProxy({
    upstream: env.BLOCKFROST_URL ?? "",
    projectId: (env.BLOCKFROST_PROJECT_ID ?? "").trim() || undefined,
    record: record as never,
  });
  return async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://local");
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "content-type": "application/json", allow: "GET" }).end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }
    if (!(env.BLOCKFROST_URL ?? "").trim()) {
      res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "not_configured" }));
      return;
    }
    const routed = url.searchParams.get("__path");
    url.searchParams.delete("__path");
    const path = routed ?? url.pathname.replace(/^\/api\/bf/, "");
    try {
      const result = await proxy.handle(path, url.searchParams, clientIp(req.headers, req.socket?.remoteAddress ?? "local"));
      res.writeHead(result.status, result.headers).end(req.method === "HEAD" ? undefined : result.body);
    } catch {
      res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: "upstream" }));
    }
  };
}

async function readJson(req: IncomingMessage, limit = 16_384): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

export type Api = ReturnType<typeof makeAgentApi>;

export function statusHandler(api: Api) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "GET") {
      res.writeHead(405, { "content-type": "application/json", allow: "GET" }).end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }
    if (!allow("status:" + clientIp(req.headers, req.socket?.remoteAddress ?? "local"), 60, 60_000)) {
      res.writeHead(429, { "content-type": "application/json" }).end(JSON.stringify({ error: "rate_limited" }));
      return;
    }
    try {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(await api.status()));
    } catch {
      res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: "upstream" }));
    }
  };
}

export function makeApi(record: PreprodRecord, env: ApiEnv): Api {
  return makeAgentApi({ record, env });
}

export function actHandler(api: Api) {
  const status = statusHandler(api);
  return async (req: IncomingMessage, res: ServerResponse) => {
    // GET reports what is running (same function, so it sees this instance's lock).
    if (req.method === "GET") return status(req, res);
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json", allow: "GET, POST" }).end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }
    let body: unknown;
    try {
      body = (req as IncomingMessage & { body?: unknown }).body ?? (await readJson(req));
      if (typeof body === "string") body = JSON.parse(body);
    } catch {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "bad_request", message: "invalid JSON" }));
      return;
    }
    const header = req.headers["x-demo-code"];
    const code = Array.isArray(header) ? header[0] : header;
    const pre = await api.precheck(body, clientIp(req.headers, req.socket?.remoteAddress ?? "local"), code);
    if (!pre.ok) {
      const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" };
      if (pre.body.retryAfterSeconds) headers["retry-after"] = String(pre.body.retryAfterSeconds);
      res.writeHead(pre.status, headers).end(JSON.stringify(pre.body));
      return;
    }
    res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
    await pre.run((event) => {
      res.write(JSON.stringify(event) + "\n");
    });
    res.end();
  };
}
