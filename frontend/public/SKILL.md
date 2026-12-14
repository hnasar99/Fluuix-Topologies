---
name: fluuix-topologies
description: Use when an AI agent needs to read a company's net position, propose or accept bilateral obligations, or settle a multilateral netting batch on Cardano (preprod testnet) through the Fluuix Topologies MCP server, acting under an on-chain agent mandate.
---

# Fluuix Topologies: using it as an AI agent

> Post-submission file, added after the AlwaysTrue Cardano DevX Hackathon deadline. The judged submission is commit `f4fd285` on `main`.
> **Testnet only.** Cardano preprod, a mock settlement token with no value, synthetic companies. Not audited.

Fluuix Topologies settles a batch of obligations between companies in one Cardano transaction: each net debtor pays at most its net position, each creditor receives at least its net minus a capped fee, and the obligation NFTs burn in the same transaction. An agent never holds the companies' funds. What it may do is written in an on-chain **mandate** (`agent_mandate`): the agent proposes, the contract guarantees.

## 1. Start the MCP server

Requirements: Node 22, [just](https://github.com/casey/just), Aiken v1.1.24 (to build the blueprint).

```bash
git clone https://github.com/hnasar99/Fluuix-Topologies && cd Fluuix-Topologies
just build-on-chain        # writes blueprint/plutus.json
just mcp                   # = cd off-chain && npx tsx ../agents/mcp-server/src/main.ts
```

MCP client config (run from the repository root):

```json
{ "mcpServers": { "fluuix-topologies": { "command": "just", "args": ["mcp"] } } }
```

There is no npm package; the server runs from a clone.

**Transport.** stdio, JSON-RPC 2.0, MCP protocol version `2024-11-05` (`serverInfo.name = "fluuix-topologies"`, version `0.1.0`). Methods: `initialize`, `tools/list`, `tools/call`, `ping`. Requests may be `Content-Length`-framed or one JSON object per line; replies are always `Content-Length`-framed. Tool results come back as one text item holding JSON. Tool descriptions inside the server are in Spanish; this file describes them in English. Source: [agents/mcp-server/src/handle.ts](https://github.com/hnasar99/Fluuix-Topologies/blob/post-submission/agents/mcp-server/src/handle.ts).

## 2. Modes: what the server can sign

| Environment | What happens |
|---|---|
| nothing set (default) | Every tool answers from a **synthetic book**. Nothing is signed or submitted (`submitted: false`). Safe to explore. |
| `TOPOLOGIES_STATE=<path to keystore>` | Chain mode for obligations and settlement, using the brewed devnet keys of the local demo. `just agent-demo` creates `agents/.demo-state.json` and runs three agents against a Yaci devnet through this server. |
| `TOPOLOGIES_NETWORK=preprod` + `BLOCKFROST_URL` (+ `BLOCKFROST_PROJECT_ID`) | `distribute_capital` and `apply_topology` read the preprod deployment ([frontend/public/preprod.json](https://github.com/hnasar99/Fluuix-Topologies/blob/post-submission/frontend/public/preprod.json)) and submit, signing with the **published demo owner keys** (test keys, worth nothing). Pass `execute: false` for a plan only. |
| `TOPOLOGIES_API_URL=https://<deployment>/api/agent/act` | `distribute_capital` and `apply_topology` forward executions to the public demo API instead of signing locally. The public API requires an access code (`x-demo-code` header) for every signing request; the MCP client in this repository does **not** send that header, so forwarded signing requests are refused with 401 `ACCESS_CODE_REQUIRED`. Use local signing (the preprod row above) or add the header yourself. |

**Wallet mode (post-submission, experimental).** The public demo API also accepts `hybrid-build`, `hybrid-submit` and `hybrid-fund` on `/api/agent/act` (same access code): the server builds an unsigned transaction where one company is a CIP-30 browser wallet, the wallet signs it with `signTx(tx, true)`, and the server merges the witnesses and submits. It is meant for a human with a browser wallet, not for MCP tools, and has not been tested end to end with a real wallet yet. See [https://github.com/hnasar99/Fluuix-Topologies/blob/post-submission/docs/cip30-hybrid.md](https://github.com/hnasar99/Fluuix-Topologies/blob/post-submission/docs/cip30-hybrid.md).

Never put a mnemonic or API key in a prompt, a file in the repo, or a tool argument. Keys live in `off-chain/.env.local` (gitignored).

## 3. Tools

| Tool | Arguments | Does |
|---|---|---|
| `get_position` | `company` | Net position of one company and the obligations it is party to. Does not return other companies' books. |
| `list_opportunities` | `company` | Netting batches the company is in, and liquidity matches. |
| `propose_obligation` | `debtor`, `creditor`, `amount` (integer), `due` (POSIX ms as a decimal string) | Proposes an obligation. Nothing is registered until the counterparty accepts. |
| `accept_obligation` | `proposalId` | The counterparty co-signs; in chain mode the obligation NFT is minted (both parties authorize). |
| `publish_liquidity` | `company`, `side` (`surplus`/`deficit`), `amount`, `termDays`, `rateBps` | Publishes a surplus or deficit offer in the book. There is no on-chain contract for liquidity offers. |
| `settle_batch` | `company` (optional) | Builds the settlement of the open batch; the net debtor's agent signs with its delegated key, under its mandate. Synthetic mode refuses (`submitted: false`). |
| `distribute_capital` | `source`, `total` (integer), `split` (list of `{to, pct}`), `execute` | Moves the mandate's metered token to other allowlisted mandates (redeemer `Capital`). Checks per-tx cap, period cap and allowlist before building; the script refuses it anyway if a check fails. |
| `apply_topology` | `instruction` (optional), `execute` | Deterministic selector (no LLM): nets a closed ring, then rebalances through `Capital`, or splits if the instruction asks. The rotating pool is simulation only. |

Demo companies: Andes, Sur, Pampeana, Litoral, Cuyo (names are matched case- and accent-insensitively).

## 4. What a mandate lets an agent do

The company's credential **is** the mandate script: one hash is the payment address, the stake credential used for withdraw-0 authorization, and the NFT policy. Rules live in [on-chain/lib/mandate.ak](https://github.com/hnasar99/Fluuix-Topologies/blob/post-submission/on-chain/lib/mandate.ak); design in [spec/agents.md](https://github.com/hnasar99/Fluuix-Topologies/blob/post-submission/spec/agents.md).

| Redeemer | Who | Allowed |
|---|---|---|
| `Owner` | owner key | Anything, including amending the terms and revoking. The mandate NFT must stay on the script. |
| `Settle` | agent or owner | Take part in a netting batch whose withdraw-0 script is on the allowlist, if `can_settle_netting` (or the owner signs). Terms and the spent counter must not change. |
| `Capital` | agent or owner | Move the metered asset only to allowlisted scripts, within `max_amount_per_tx` and `max_amount_per_period`; the period counter must be updated honestly. |
| `Register` | agent or owner | Authorize an obligation registration while the metered asset stays on the script. |

Never possible for the agent: pay a key address, edit its own mandate, act after `expiry` (the transaction's validity window must end by then) or once `revoked`. Known limitation: the continuing output's **stake** credential is not pinned (see [SECURITY.md](https://github.com/hnasar99/Fluuix-Topologies/blob/post-submission/SECURITY.md#known-limitation-stake-credential-not-pinned)).

Deployed preprod mandates (recorded in `frontend/public/preprod.json`, checked by `just check-preprod`):

- Andes `addr_test1wzuhyzuvkzh4zfrlvpcv29y7tjklwdx07kryav3ewg0reaql487j0`
- Sur `addr_test1wqvpqgm4flfer7kclvfdjf79gv58pztxph23lxvqz6veh8qrrakm2`
- Pampeana `addr_test1wpxn6ahf9m535c3dm9yg3h6atkflaqm5aumysj7nvkya3gcgx05va`

## 5. Verify before you trust

```bash
just test            # Aiken tests, off-chain tests, devnet round-trip if available
just check-preprod   # recompile validators, compare hashes with preprod (public Koios API, no keys)
just verify-evidence # SHA-256 of the stored node replies of the 17 rejected attacks
```

Threats and the tests that cover them: [docs/threat-model.md](https://github.com/hnasar99/Fluuix-Topologies/blob/post-submission/docs/threat-model.md).
