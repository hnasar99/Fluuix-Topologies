// Client of the demo API. POST /api/agent/act builds, signs and submits on
// preprod on the server, and streams its progress as NDJSON events. The
// browser holds no keys and no Blockfrost key: reads go through /api/bf.

import type { ActEvent, ActRequest } from "../../off-chain/src/server/agentApi.js";
import { t, type Key } from "./i18n.js";

export type DoneEvent = Extract<ActEvent, { type: "done" }>;

const CODES: Record<string, Key> = {
  busy: "api.busy",
  signing_disabled: "api.disabled",
  rate_limited: "api.rate",
  daily_cap: "api.daily",
};

export class ActError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function act(request: ActRequest, onEvent: (event: ActEvent) => void): Promise<DoneEvent> {
  const response = await fetch("/api/agent/act", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  if (!response.ok || !response.body) {
    let body: { error?: string; message?: string } = {};
    try {
      body = await response.json();
    } catch {
      // Not JSON: a platform error page.
    }
    const code = body.error ?? String(response.status);
    throw new ActError(code, CODES[code] ? t(CODES[code]!) : body.message ?? t("api.unreachable", { s: response.status }));
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done: DoneEvent | null = null;
  const take = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as ActEvent;
    if (event.type === "done") done = event;
    onEvent(event);
  };
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let cut = buffer.indexOf("\n");
    while (cut >= 0) {
      take(buffer.slice(0, cut));
      buffer = buffer.slice(cut + 1);
      cut = buffer.indexOf("\n");
    }
  }
  take(buffer);
  const result = done as DoneEvent | null;
  if (!result) throw new ActError("stream", t("api.stream"));
  if (result.error?.startsWith("busy")) throw new ActError("busy", t("api.busy"));
  return result;
}
