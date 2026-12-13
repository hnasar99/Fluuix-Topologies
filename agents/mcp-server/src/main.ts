// stdio MCP server. One JSON-RPC message per Content-Length frame.
// Logs go to stderr so they do not break the protocol stream.

import { handleRpc, type RpcMessage } from "./handle.js";

const chunks: Buffer[] = [];

function takeMessage(): RpcMessage | null {
  const buffered = Buffer.concat(chunks);
  const headerEnd = buffered.indexOf("\r\n\r\n");
  if (headerEnd === -1) {
    const lineEnd = buffered.indexOf("\n");
    if (lineEnd === -1) return null;
    const line = buffered.subarray(0, lineEnd).toString("utf8").trim();
    if (!line.startsWith("{")) return null;
    chunks.length = 0;
    chunks.push(buffered.subarray(lineEnd + 1));
    return JSON.parse(line) as RpcMessage;
  }
  const header = buffered.subarray(0, headerEnd).toString("utf8");
  const match = /Content-Length:\s*(\d+)/i.exec(header);
  if (!match) throw new Error("Un frame MCP no trae Content-Length");
  const length = Number(match[1]);
  const bodyStart = headerEnd + 4;
  if (buffered.length < bodyStart + length) return null;
  const body = buffered.subarray(bodyStart, bodyStart + length).toString("utf8");
  chunks.length = 0;
  chunks.push(buffered.subarray(bodyStart + length));
  return JSON.parse(body) as RpcMessage;
}

function write(message: Record<string, unknown>): void {
  const json = Buffer.from(JSON.stringify(message));
  process.stdout.write(`Content-Length: ${json.length}\r\n\r\n`);
  process.stdout.write(json);
}

let reading = false;

async function drain(): Promise<void> {
  if (reading) return;
  reading = true;
  try {
    for (;;) {
      const message = takeMessage();
      if (!message) break;
      const response = await handleRpc(message);
      if (response) write(response);
    }
  } finally {
    reading = false;
  }
  if (Buffer.concat(chunks).length > 0) void drain();
}

process.stdin.on("data", (chunk: Buffer) => {
  chunks.push(chunk);
  void drain().catch((error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    process.stderr.write(`mcp: ${text}\n`);
  });
});

process.stdin.on("end", () => {
  process.exit(0);
});
