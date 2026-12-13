import { describe, expect, it } from "vitest";

import { handleRpc } from "../../agents/mcp-server/src/handle.js";

describe("topologies MCP", () => {
  it("lists the six tools and answers a position from the synthetic book", async () => {
    const init = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(init).toMatchObject({
      result: { serverInfo: { name: "fluuix-topologies" } },
    });
    const listed = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = (listed?.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
    expect(names).toEqual([
      "get_position",
      "list_opportunities",
      "propose_obligation",
      "accept_obligation",
      "publish_liquidity",
      "settle_batch",
    ]);
    const position = await handleRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_position", arguments: { company: "sur" } },
    });
    const text = (position?.result as { content: { text: string }[] }).content[0]?.text ?? "";
    const body = JSON.parse(text) as { company: string; net: number; obligations: { debtor: string }[] };
    expect(body.company).toBe("sur");
    expect(body.net).not.toBe(0);
    expect(body.obligations.every((item) => item.debtor === "sur" || JSON.stringify(item).includes("sur"))).toBe(
      true,
    );
  });

  it("ignores notifications", async () => {
    expect(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
  });
});
