import { describe, expect, it } from "vitest";

import { handleRpc } from "../../agents/mcp-server/src/handle.js";

describe("topologies MCP", () => {
  it("lists the eight tools and answers a position from the synthetic book", async () => {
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
      "distribute_capital",
      "apply_topology",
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

  const call = async (name: string, args: Record<string, unknown>) => {
    const reply = await handleRpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } });
    const result = reply?.result as { content: { text: string }[]; isError: boolean };
    return { isError: result.isError, body: result.isError ? result.content[0]?.text : JSON.parse(result.content[0]?.text ?? "{}") };
  };

  it("distribute_capital plans a split inside the caps without sending", async () => {
    const { body } = await call("distribute_capital", {
      source: "Andes",
      total: 40,
      split: [
        { to: "Sur", pct: 50 },
        { to: "Pampeana", pct: 50 },
      ],
    });
    expect(body.submitted).toBe(false);
    expect(body.ok).toBe(true);
    expect(body.legs).toEqual([
      { to: "sur", amount: 20 },
      { to: "pampeana", amount: 20 },
    ]);
  });

  it("distribute_capital refuses a split over the per-transaction cap", async () => {
    const { body } = await call("distribute_capital", { source: "andes", total: 2_000_000, split: [{ to: "sur", pct: 100 }] });
    expect(body.ok).toBe(false);
    expect(body.checks.find((c: { label: string }) => c.label === "Tope por transacción").ok).toBe(false);
  });

  it("distribute_capital refuses a destination outside the allowlist", async () => {
    const { body } = await call("distribute_capital", { source: "andes", total: 10, split: [{ to: "Litoral", pct: 100 }] });
    expect(body.ok).toBe(false);
  });

  it("apply_topology nets the ring first and then rebalances", async () => {
    const { body } = await call("apply_topology", {});
    expect(body.steps.map((s: { kind: string }) => s.kind)).toEqual(["netting", "balancer"]);
    expect(body.narrative[0]).toContain("Detecté el anillo");
  });

  it("ignores notifications", async () => {
    expect(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
  });
});
