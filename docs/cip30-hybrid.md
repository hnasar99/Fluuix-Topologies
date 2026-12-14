# Hybrid CIP-30 mode (post-submission)

> Added after the AlwaysTrue Cardano DevX Hackathon deadline. The judged submission is commit `f4fd285` on `main`.
> **Status: built and unit-tested offline; not yet tested end-to-end with a real browser wallet.** See [What was not tested](#what-was-not-tested).

The public demo signs everything with published demo wallets. Hybrid mode lets a visitor connect their own CIP-30 wallet (Lace, Eternl, …, on **preprod**) and **play one company**. The other four companies stay server-signed demo wallets. Demo mode stays the default: nothing changes until the visitor clicks **Connect wallet** in the header (EN default, ES toggle like the rest of the UI).

## What the visitor's wallet signs

| Step | Who builds | Who signs | Who submits |
|---|---|---|---|
| Get mock tokens (`hybrid-fund`) | server | the played company's demo wallet only (it hands the visitor 100 mock + 2 tADA) | server |
| Register an obligation with a demo company (`hybrid-build` op `register`) | server (Mesh) | **visitor's wallet** (its key is debtor or creditor; both must authorize the obligation NFT) + the counterparty's demo wallet | server, after merging both witnesses |
| Settle a batch that includes the played company (`hybrid-build` op `settle`) | server (Mesh) | **visitor's wallet** if the played company is the net debtor (it pays from its own UTxOs and must authorize); otherwise only the demo net debtor | server |

Mandate-related owner signatures: **not applicable** in this mode. The played company acts with its wallet key directly (the "studio fallback" path described in the README), not through an `agent_mandate` script, because a mandate's owner key is fixed in its on-chain datum and belongs to the published demo wallet. Opening a mandate owned by the visitor's key is a possible next step and is not built.

Fees: when the visitor's company is the debtor of a registration, or the net debtor of a settlement, the visitor's wallet pays the fee and provides the inputs, so it needs tADA from the [preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet).

## Flow

1. Browser → `POST /api/agent/act` `{ action: "hybrid-build", op, player: { company, address }, … }` with the `x-demo-code` header. `address` is the hex (or bech32) that the wallet's `getChangeAddress()` returned; the server converts it, refuses mainnet and script addresses.
2. Server builds the transaction with Mesh, with the visitor's address as payer (address + UTxOs read from Blockfrost; no wallet object on the server) when the visitor's company pays. It streams an `unsigned` event: `{ tx, txHash, fee, ticket, playerSigns }`.
3. Browser → wallet `api.signTx(tx, true)` (partial sign) → a witness set. If `playerSigns` is false the wallet is not asked.
4. Browser → `POST /api/agent/act` `{ action: "hybrid-submit", tx, witness, ticket }` (access code again).
5. Server checks the ticket, rebuilds the body from CBOR (`builder.fromCbor`), checks that its hash is the ticket's, merges the wallet's witness (`addWitnesses`, verified against the body), adds the demo witnesses the ticket names, refuses if any key is still missing, submits, waits for the block.

### The ticket

`base64url(JSON{ v, op, txHash, serverSigns, player, playerSigns, exp }) . HMAC-SHA256`. The server only signs a body whose hash it issued a ticket for, only for the demo companies named in that ticket, and only for 15 minutes. Tickets are stateless, so build and submit may land on different serverless instances. The HMAC key is `HYBRID_TICKET_SECRET`, or a value derived from `DEMO_ACCESS_CODE` (never the code itself). With neither set, hybrid signing is refused.

### Guards (same as every signing request)

Access code (`x-demo-code`, 401 `ACCESS_CODE_REQUIRED` otherwise), `SIGNING_ENABLED` kill switch, per-IP rate limit, one action in flight per instance, daily transaction cap, mempool check. The build step holds the lock only while building; the time the visitor spends in the wallet holds nothing.

## Code

- [off-chain/src/server/hybrid.ts](../off-chain/src/server/hybrid.ts): tickets, address check, `buildHybridRegister`, `buildHybridSettle`, `completeHybrid`.
- [off-chain/src/server/agentApi.ts](../off-chain/src/server/agentApi.ts): actions `hybrid-build`, `hybrid-submit`, `hybrid-fund` (validation in `parseRequest`, execution in `runHybrid`).
- [frontend/src/wallet.ts](../frontend/src/wallet.ts): CIP-30 discovery, `enable()`, network check, decline detection.
- [frontend/src/hybrid.ts](../frontend/src/hybrid.ts): the "Your wallet" tab.

## Tests (automated, offline)

`cd off-chain && npx vitest run src/server/hybrid.test.ts src/server/hybridApi.test.ts`

- Tickets: round trip; another secret; an edited body (adding a company the server would sign for); expired; malformed; secret derivation.
- Wallet address: bech32 and CIP-30 hex accepted; mainnet, script and garbage refused.
- Unsigned build and witness merge, on an offline builder (fixed protocol parameters, in-memory UTxOs): a body paid by the visitor's address needs the visitor's key and the demo key; a CIP-30-style witness set and the demo witness merge into a complete transaction; a wallet that returns the full signed tx also works; a missing visitor witness, a witness from another wallet, and a ticket of another body are refused.
- API: request validation for the three actions; every hybrid action answers 401 without the access code or with a wrong one.

The offline merge test uses a key-only body with the same signer shape as a registration (visitor pays, visitor and demo key must sign). The Plutus parts of a real registration or settlement (obligation mint, netting withdraw-0) are the same builders the demo already uses on preprod, but **their hybrid combination has not been submitted to preprod**.

## What was not tested

- No real browser wallet (Lace, Eternl, …) was used: `enable()`, `getNetworkId()`, `getChangeAddress()` and `signTx(tx, true)` were not exercised against an actual extension.
- No hybrid transaction was submitted to preprod (no deploy, no Blockfrost key used for this work).
- Wallet-specific behavior with required signers (`required_signers` in the body) is assumed from CIP-30; some wallets may show warnings or refuse partial signing.
- The UI was type-checked and built (`vite build`), not clicked through.

## Manual test checklist (preprod)

Prereqs: a deployment with `SIGNING_ENABLED=true`, `BLOCKFROST_URL`/`BLOCKFROST_PROJECT_ID` for preprod, `DEMO_ACCESS_CODE` (optionally `HYBRID_TICKET_SECRET`); a browser with Lace or Eternl set to **preprod**, with ~50 tADA from the faucet.

1. Open the dashboard. Demo mode works as before (Live network, Ask the agent, Run it again). No wallet prompt appears.
2. Click **Connect wallet**. The "Your wallet" tab appears; the wallets found are listed. With no extension: the "No CIP-30 wallet found" message.
3. Connect with the wallet on mainnet: the wrong-network message, no connection. Switch to preprod and connect: address shown.
4. Pick a company (e.g. Cuyo). Toggle ES/EN: every label switches language.
5. **Get mock tokens**: the access-code modal appears if not entered; then one tx from Cuyo's demo wallet; the wallet shows +100 MOCK and +2 tADA after the block.
6. **Register** "Cuyo owes Andes 10": the wallet asks to sign (partial). Approve. One tx confirmed; it appears under "3. Settle". On Cardanoscan the obligation datum names your key hash as debtor and Andes's key as creditor.
7. Register "Cuyo is owed by Sur 4" (you are creditor; Sur pays the fee): the wallet asks to sign (authorization only).
8. Decline a signature in the wallet: "You declined to sign" and nothing is submitted.
9. **Settle** both: Cuyo's net is −6, so your wallet pays and signs. Andes is paid its net (minus at most the fee cap) and nothing moves for Sur beyond its net. Confirm on Cardanoscan that both obligation NFTs burned.
10. Register "Cuyo is owed by Andes 10" and settle it alone: Andes is the net debtor, so the wallet is **not** asked ("the server signs and submits").
11. Without the access code (clear session storage): every hybrid action asks for it; a wrong code gets 401.
12. Wait more than 15 minutes between build and approval (or edit the ticket in devtools): the submit is refused (expired / not issued by this server).
13. **Leave wallet mode**: the tab disappears; demo mode keeps working.
