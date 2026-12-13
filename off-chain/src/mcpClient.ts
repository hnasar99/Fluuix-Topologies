// A small MCP client. Frames are Content-Length, which is what the server speaks.

import { type ChildProcess } from "node:child_process";

type Rpc = { jsonrpc?: string; id?: number; result?: unknown; error?: { message?: string } };

export function encode(message: unknown): string {
  const json = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`;
}

export class McpClient {
  private buffer = Buffer.alloc(0);
  private waiters: { resolve: (value: Rpc) => void; reject: (error: Error) => void }[] = [];
  private nextId = 1;

  constructor(private readonly child: ChildProcess) {
    child.stdout?.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.pump();
    });
    child.on("exit", (code) => {
      const error = new Error(`El servidor MCP terminó (${code ?? "sin código"})`);
      for (const waiter of this.waiters) waiter.reject(error);
      this.waiters = [];
    });
  }

  private pump(): void {
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const header = this.buffer.subarray(0, headerEnd).toString("utf8");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) throw new Error("Respuesta MCP sin Content-Length");
      const length = Number(match[1]);
      const start = headerEnd + 4;
      if (this.buffer.length < start + length) return;
      const body = this.buffer.subarray(start, start + length).toString("utf8");
      this.buffer = this.buffer.subarray(start + length);
      const message = JSON.parse(body) as Rpc;
      const waiter = this.waiters.shift();
      if (!waiter) throw new Error("Respuesta MCP sin pedido pendiente");
      waiter.resolve(message);
    }
  }

  request(method: string, params?: unknown): Promise<Rpc> {
    const id = this.nextId;
    this.nextId += 1;
    const body = encode({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.child.stdin?.write(body);
    });
  }

  notify(method: string): void {
    this.child.stdin?.write(encode({ jsonrpc: "2.0", method }));
  }

  async tool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const response = await this.request("tools/call", { name, arguments: args });
    if (response.error) throw new Error(response.error.message ?? "MCP error");
    const result = response.result as { content?: { text?: string }[]; isError?: boolean };
    const text = result.content?.[0]?.text ?? "";
    if (result.isError) throw new Error(text);
    return text ? JSON.parse(text) : null;
  }
}
