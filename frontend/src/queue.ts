// The attention queue, kept in this browser (localStorage). Items come from the
// agent's pre-flight (blocked steps), from the demo API ("rejected" and
// "round" events) and from the deliberate rejections of the Mandates tab.

import { blockingLegs, proposalOf, type AmendChange, type QueueItem, type QueueLeg, type QueueStatus, type Rejection } from "../../off-chain/src/attention.js";

const KEY = "fluuix-topologies-attention-v1";
const listeners = new Set<() => void>();

export function items(): QueueItem[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "[]") as QueueItem[];
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function save(list: QueueItem[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(0, 40)));
  } catch {
    // Private mode: the queue lasts for this page only.
  }
  for (const listener of listeners) listener();
}

export function onQueue(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const openCount = () => items().filter((item) => item.status !== "done" && item.status !== "discarded").length;

export function add(item: Omit<QueueItem, "id" | "createdAt" | "status" | "txHashes"> & { status?: QueueStatus }): QueueItem {
  const list = items();
  // The same blocked action twice is one item.
  const sig = JSON.stringify([item.kind, item.mandate, item.request, item.legs.map((leg) => leg.rejections.map((r) => r.code))]);
  const same = list.find((other) => other.status !== "done" && other.status !== "discarded" && JSON.stringify([other.kind, other.mandate, other.request, other.legs.map((leg) => leg.rejections.map((r) => r.code))]) === sig);
  if (same) return same;
  const proposal = item.proposal ?? firstProposal(item.legs);
  const full: QueueItem = { ...item, proposal, id: Math.random().toString(36).slice(2, 10), createdAt: Date.now(), status: item.status ?? "on_hold", txHashes: [] };
  save([full, ...list]);
  return full;
}

function firstProposal(legs: QueueLeg[]): { mandate: string; change: AmendChange } | undefined {
  for (const leg of blockingLegs({ legs })) {
    const change = proposalOf(leg.rejections);
    if (change && leg.mandate) return { mandate: leg.mandate, change };
  }
  return undefined;
}

export function patch(id: string, change: Partial<QueueItem>): void {
  save(items().map((item) => (item.id === id ? { ...item, ...change, txHashes: [...new Set([...(item.txHashes ?? []), ...(change.txHashes ?? [])])] } : item)));
}

export function clearClosed(): void {
  save(items().filter((item) => item.status !== "done" && item.status !== "discarded"));
}

export function legOf(label: string, mandate: string | undefined, rejections: Rejection[]): QueueLeg {
  return { label, mandate, rejections };
}
