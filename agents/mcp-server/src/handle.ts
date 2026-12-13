// MCP tool dispatch for Fluuix Topologies. Chain actions run only when
// TOPOLOGIES_STATE points at a demo keystore. Otherwise the tools answer from
// the synthetic book.

import { existsSync } from "node:fs";

import {
  getPosition,
  listOpportunities,
  markAccepted,
  proposeObligation,
  publishLiquidity,
  syntheticBook,
  type AgentBook,
} from "../../../off-chain/src/agentBook.js";
import { chainAccept, chainPropose, chainSettle, openSession, type ChainSession } from "../../../off-chain/src/agentService.js";
import { bookFromState, loadState, saveState } from "../../../off-chain/src/agentState.js";
import type { LiquiditySide } from "../../../off-chain/src/liquidity.js";
import { applyTopologyTool, distributeCapitalTool } from "../../../off-chain/src/agentTools.js";

export type RpcId = string | number | null;

export type RpcMessage = {
  jsonrpc?: string;
  id?: RpcId;
  method?: string;
  params?: Record<string, unknown>;
};

const statePath = (process.env.TOPOLOGIES_STATE ?? "").trim();

let sessionPromise: Promise<ChainSession> | null = null;

function session(): Promise<ChainSession> | null {
  if (!statePath || !existsSync(statePath)) return null;
  sessionPromise ??= openSession(statePath);
  return sessionPromise;
}

function book(): AgentBook {
  if (statePath && existsSync(statePath)) return bookFromState(loadState(statePath));
  return syntheticBook();
}

const tools = [
  {
    name: "get_position",
    description:
      "Posición neta de una empresa y las obligaciones en las que es parte. No devuelve el libro del resto.",
    inputSchema: {
      type: "object",
      properties: { company: { type: "string" } },
      required: ["company"],
    },
  },
  {
    name: "list_opportunities",
    description: "Lotes de neteo en los que está la empresa, y coincidencias de liquidez.",
    inputSchema: {
      type: "object",
      properties: { company: { type: "string" } },
      required: ["company"],
    },
  },
  {
    name: "propose_obligation",
    description:
      "Propone una obligación. No se registra hasta que la contraparte llama a accept_obligation.",
    inputSchema: {
      type: "object",
      properties: {
        debtor: { type: "string" },
        creditor: { type: "string" },
        amount: { type: "integer" },
        due: { type: "string", description: "POSIX milliseconds, as a decimal string." },
      },
      required: ["debtor", "creditor", "amount", "due"],
    },
  },
  {
    name: "accept_obligation",
    description: "La contraparte cofirma y, si hay un mandato en cadena, registra la obligación.",
    inputSchema: {
      type: "object",
      properties: { proposalId: { type: "string" } },
      required: ["proposalId"],
    },
  },
  {
    name: "publish_liquidity",
    description: "Publica una oferta de superávit o déficit: importe, plazo y tasa mínima o máxima.",
    inputSchema: {
      type: "object",
      properties: {
        company: { type: "string" },
        side: { type: "string", enum: ["surplus", "deficit"] },
        amount: { type: "integer" },
        termDays: { type: "integer" },
        rateBps: { type: "integer" },
      },
      required: ["company", "side", "amount", "termDays", "rateBps"],
    },
  },
  {
    name: "settle_batch",
    description:
      "Arma la liquidación del lote abierto. El agente deudor firma con su clave delegada, bajo el mandato.",
    inputSchema: { type: "object", properties: { company: { type: "string" } } },
  },
  {
    name: "distribute_capital",
    description:
      "Mueve el token medido del mandato de una empresa a los mandatos de su lista (redeemer Capital), en una tx con una salida por destino. Chequea topes por tx y por período y la lista antes de armarla; el script la rechaza si se pasa. Sin TOPOLOGIES_NETWORK=preprod devuelve el plan sin enviar.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Empresa de origen, p. ej. Andes." },
        total: { type: "integer", description: "Unidades enteras del token mock." },
        split: {
          type: "array",
          items: {
            type: "object",
            properties: { to: { type: "string" }, pct: { type: "integer" } },
            required: ["to", "pct"],
          },
        },
        execute: { type: "boolean", description: "false: solo el plan y los chequeos." },
      },
      required: ["source", "total", "split"],
    },
  },
  {
    name: "apply_topology",
    description:
      "Lee el estado (obligaciones abiertas, posiciones, superávit y déficit) y elige la topología: netea un anillo cerrado, después rebalancea con Capital, o reparte si la instrucción lo pide. El pool rotativo es solo simulación. Devuelve la decisión en castellano y las tx.",
    inputSchema: {
      type: "object",
      properties: {
        instruction: { type: "string", description: "Opcional. P. ej. \"Distribuí 40 de Andes: 50% a Sur y el resto a Pampeana\"." },
        execute: { type: "boolean", description: "false: solo la decisión." },
      },
    },
  },
];

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const company = String(args.company ?? "");
  if (name === "get_position") return getPosition(book(), company);
  if (name === "list_opportunities") return listOpportunities(book(), company);
  if (name === "publish_liquidity") {
    const offer = {
      company,
      side: String(args.side) as LiquiditySide,
      amount: Number(args.amount),
      termDays: Number(args.termDays),
      rateBps: Number(args.rateBps),
    };
    if (statePath && existsSync(statePath)) {
      const state = loadState(statePath);
      const current = bookFromState(state);
      const published = publishLiquidity(current, offer);
      const index = state.offers.findIndex((item) => item.company === company && item.side === offer.side);
      if (index >= 0) state.offers[index] = published;
      else state.offers.push(published);
      saveState(statePath, state);
      return published;
    }
    return publishLiquidity(book(), offer);
  }
  if (name === "propose_obligation") {
    const input = {
      debtor: String(args.debtor),
      creditor: String(args.creditor),
      amount: Number(args.amount),
      due: String(args.due),
    };
    const live = session();
    if (live) return chainPropose(await live, input);
    const proposal = proposeObligation(book(), input);
    return { ...proposal, submitted: false };
  }
  if (name === "accept_obligation") {
    const proposalId = String(args.proposalId);
    const live = session();
    if (live) {
      const accepted = await chainAccept(await live, proposalId);
      return { ...accepted, submitted: true };
    }
    return { ...markAccepted(book(), proposalId), submitted: false };
  }
  if (name === "settle_batch") {
    const live = session();
    if (!live) {
      return {
        submitted: false,
        note: "No hay TOPOLOGIES_STATE. El lote sintético no se liquida.",
      };
    }
    const txHash = await chainSettle(await live);
    return { submitted: true, txHash, signedBy: "agent key of the net debtor, under its mandate" };
  }
  if (name === "distribute_capital") return distributeCapitalTool(args);
  if (name === "apply_topology") return applyTopologyTool(args);
  throw new Error(`Herramienta desconocida: ${name}`);
}

export async function handleRpc(message: RpcMessage): Promise<Record<string, unknown> | null> {
  if (message.id === undefined || message.id === null) return null;
  try {
    if (message.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "fluuix-topologies", version: "0.1.0" },
        },
      };
    }
    if (message.method === "tools/list") {
      return { jsonrpc: "2.0", id: message.id, result: { tools } };
    }
    if (message.method === "ping") {
      return { jsonrpc: "2.0", id: message.id, result: {} };
    }
    if (message.method === "tools/call") {
      const params = message.params ?? {};
      const name = String(params.name ?? "");
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      try {
        const value = await callTool(name, args);
        return {
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: JSON.stringify(value) }], isError: false },
        };
      } catch (error) {
        const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
        return {
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text }], isError: true },
        };
      }
    }
    return {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `Método no implementado: ${message.method}` },
    };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: text } };
  }
}
