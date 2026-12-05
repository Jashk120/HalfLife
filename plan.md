# Halflife — Build Plan (x402 + Hedera)

> **One line.** Halflife is a data marketplace where data is **priced by how stale it is** —
> fresh data costs more, older data costs less — and the price is settled per request with
> **x402** on **Hedera**, not negotiated and not escrowed.

Status legend: **DONE** · **NEXT** · **PLANNED** · **RESEARCH**

---

## 1. Thesis

Digital data is sold as a flat good: a query costs the same whether it is three seconds old or
three hours old. But the value of a data point is almost entirely **recency**. A trading agent
pays for an edge that exists only while the data is current, and that edge decays — often to
zero — within seconds. Flat pricing overcharges for old data and underprices fresh data, and it
forces every buyer to guess a single "fresh enough" tier.

Halflife makes **staleness the price**. Every snapshot carries an objectively measurable age,
and a decaying price curve turns that age into a price. The buyer sees exactly what they are
paying for and why. Nobody negotiates freshness; the curve is public, and the price is fully
determined at the moment of purchase.

The second-order effect is the point: because a seller is paid more for being fresher, the
incentive runs toward faster indexers and better feeds, and the price of freshness becomes an
**observable market number** instead of a private contract.

---

## 2. The core mechanism

```text
price(age, demand) = decay(age) × demandMultiplier(demand) / 1e18
```

- **`decay(age)`** — monotonically decreasing in age, clamped at a `floor`. Two modes:
  - **linear**: `p0` falls to `floor` at `aMax`, then flat.
  - **smooth halving**: `p0` halves every `halfLife` seconds, with **piecewise-linear
    interpolation inside each period** so the curve is continuous (not a staircase):
    `k = age / halfLife`, `r = age % halfLife`,
    `value = (p0 >> k) * (2·halfLife - r) / (2·halfLife)`.
- **`demandMultiplier(demand)`** — a congestion term: exactly `1e18` at or below `baseline`,
  rising linearly above it (`1e18 + k·(demand - baseline)`), capped at `maxMult`. Demand is a
  **time-decayed EMA of purchases** (no epoch resets). **Off in the demo** (`maxMult = 1e18`).
- **Units**: prices are atomic units of the settlement asset (6-decimal HLFUSD/USDC); age is
  seconds; the multiplier is 1e18 fixed point. All math is integer / fixed-point — no floating
  point.

### Worked example

Dataset: `p0 = 2.00 HLFUSD`, `floor = 0.20`, `aMax = 86_400` (24h), linear.

A snapshot posted at `T`, bought at `T + 43_200` (12h old):

1. `decay = 2.00 - (2.00 - 0.20) × 43_200 / 86_400 = 1.10`
2. `demandMultiplier = 1.0` (demo) → `price = 1.10`
3. x402 transfers exactly `1.10` from the buyer to the snapshot's seller; the facilitator pays
   the Hedera network fee.

No escrow, no change, no refund path — none is needed.

---

## 3. The chosen market model — a posted-snapshot order book ("Model B")

There are two ways to sell data, and the choice defines everything else:

| | Request / escrow model | **Posted-snapshot order book (chosen)** |
|---|---|---|
| Seller | fetches on demand, after payment | **posts** snapshots up front |
| Price known at purchase? | no — final age is unknown when money moves | **yes** — the snapshot already exists with a committed timestamp |
| Machinery | escrow + ceiling + settle + refund | **one atomic x402 request** |

We chose the **order book**. Because the snapshot exists before the purchase and its source
timestamp is committed, its **age is knowable at purchase**, so the price is exact.

The register is therefore **the order book**: authorized publishers post snapshots, and buyers
take them at the current price. Snapshots past their freshness limit cannot be bought. There is
no `migrate` transaction in this branch; staleness is computed from `age > limit`.

---

## 4. Architecture

```text
             ┌────────────────────────────────────────────────────────────┐
             │ Data layer                                                  │
             │ Chainlink ETH/USD · Arbitrum gas · Polymarket · CoinGecko    │
             └───────────────┬────────────────────────────────────────────┘
                             │ publisher posts (payload, observedAt, metaBlock)
                             ▼
   ┌──────────────────────────────────────────────────────────────────────────┐
   │ Halflife server                                                           │
   │                                                                          │
   │  DatasetRegistry (server store)   FreshnessRegister (snapshot order book) │
   │  curves, payees, publishers       frozen curve/demand, FRESH→STALE        │
   │                                                                          │
   │  GET /api/quote/:id?at=           free quote, freezes the price            │
   │  GET /api/data/:id?at=            x402 exact payment → payload             │
   │  POST /api/buy                    server-side keyless buyer                │
   │  GET /api/books                   ledger + HashScan receipts               │
   └───────────────┬───────────────────────────────────────────────┬──────────┘
                   │ 402 challenge                                 │ payload + PAYMENT-RESPONSE
                   ▼                                               │
   ┌───────────────────────────────┐                               │
   │ x402 exact (v2)               │                               │
   │ hedera:testnet | hedera:mainnet│                              │
   │ HTS asset or HBAR             │                               │
   │ payTo = snapshot seller       │                               │
   └───────────────┬───────────────┘                               │
                   │ partially signed TransferTransaction          │
                   ▼                                               │
   ┌───────────────────────────────┐                               │
   │ Facilitator                   │ co-signs fee payer, submits   │
   │ x402.org (testnet) / self-host│ waits for consensus           │
   └───────────────┬───────────────┘                               │
                   ▼                                               │
   ┌───────────────────────────────┐                               ▼
   │ Hedera                        │                  browser / agent / MCP
   │ HTS transfer + mirror node    │
   └───────────────────────────────┘
```

### 4.1 Components

| Component | Responsibility |
|---|---|
| `lib/src/price.ts` | Pure fixed-point math: linear + smooth halving, demand multiplier, EMA, validation. |
| `lib/src/server/store.ts` | The order book: datasets, snapshots with frozen pricing basis, quotes, ledger, demand state, ingestion, verification. |
| `lib/src/server/feeds.ts` | Canonical payload builders for Chainlink, Arbitrum gas, Polymarket, CoinGecko, Yahoo, generic HTTP. |
| `lib/src/hedera.ts` | CAIP-2 ids, mirror node, HashScan, fee payer discovery. |
| `lib/src/x402.ts` | x402 v2 Hedera client, challenge/receipt decoding, `buyWithX402`. |
| `app/` | Next.js dashboard + API; x402-protected `/api/data/:id`; server-side buyer. |
| `mcp/` | Agent surface: discover, quote, challenge, buy, verify, books. |
| `scripts/` | setup, seed, ingest, seller loop, verify, direct buy, smoke, facilitator. |

### 4.2 x402 exact on Hedera — **DONE**

- Scheme `exact`, x402 version 2, network `hedera:testnet` / `hedera:mainnet`.
- Asset: HTS token (`0.0.x`) or HBAR (`0.0.0`). Demo creates a 6-decimal HTS `HLFUSD`.
- Buyer authorization: partially signed Hedera `TransferTransaction` — **not EIP-3009**.
- Facilitator fee payer: advertised in `extra.feePayer`; `GET /supported` is the source of
  truth. Public `https://x402.org/facilitator` supports `hedera:testnet`.
- Settlement is a real Hedera transaction; `PAYMENT-RESPONSE` carries the transaction id.
- Mainnet requires Blocky402/Ax402 or `npm run facilitator` (self-hosted).

### 4.3 Quote freezing — **DONE**

x402 `exact` compares the signed amount to the challenge amount. Because Halflife's price
decays every second, the paid URL carries `?at=<unix>`; both the challenge and the retry compute
the same amount from that fixed timestamp. `at` is bounded (no future beyond skew, no
pre-snapshot, expiry after the quote TTL). Without `at`, a stable 5-minute bucket is used.

This is the central design decision of the migration. A naive "compute current price on every
request" implementation fails x402 verification on retry.

### 4.4 Delivery and ledger — **DONE**

`withX402` verifies the payment, runs the handler, and settles only if the handler returns a
success. The payload is private server state, so the old public-`payloadURI` leak is gone.
After settlement, an `onAfterSettle` hook writes the ledger row with the transaction id, payer,
age, price, quote timestamp, and payload hash.

### 4.5 Dashboard — **DONE**

- Live decay chart with frozen snapshot curves, fresh/stale markers, maxAge and floor lines.
- Snapshot table with live prices and BUY.
- Four-step x402 receipt: quote → 402 challenge → Hedera settlement → delivered.
- Raw `accepts[]` inspector (scheme/network/amount/asset/payTo/feePayer).
- Honest failure: buying a stale snapshot returns the real 410, with no payment.
- Agent panel, feed detail, seller register/post panel, books with HashScan links.

### 4.6 Agent surface — **DONE**

MCP tools: `health`, `list_datasets`, `get_dataset`, `get_curve`, `quote`, `list_snapshots`,
`get_payment_challenge`, `buy`, `verify_purchase`, `get_books`. The `get_payment_challenge` tool
exposes the raw 402 challenge so an agent can reason about the exact payment before buying.

---

## 5. End-to-end purchase flow

1. **Register.** A seller registers a feed (`name`, `symbol`, `feedUrl`, curve, `maxAge`) and a
   Hedera `payTo` account.
2. **Post.** The publisher fetches the source, canonicalizes the payload, hashes it, and posts
   `(dataset, payload, payloadHash, metaBlock, observedAt)`. The snapshot freezes the curve,
   demand parameters, `maxAge`, and seller.
3. **Quote.** A buyer calls `GET /api/quote/:id`. The server returns the price at `at`, the
   `payUrl` with `?at=`, the asset, `payTo`, and the facilitator fee payer.
4. **Pay.** The buyer sends `GET /api/data/:id?at=…` and receives `402` with
   `PAYMENT-REQUIRED`. It signs a Hedera token transfer and retries with `PAYMENT-SIGNATURE`.
5. **Settle + deliver.** The facilitator verifies, co-signs, submits, and the server settles
   after the handler returns the payload. The response carries `PAYMENT-RESPONSE`.
6. **Record.** The ledger stores the receipt; books and the dashboard show the transaction id
   and HashScan link.
7. **Age out.** Once `age > maxAge`, the snapshot is STALE: quotes return 410 and no payment
   challenge is issued. No migration transaction is needed.

---

## 6. Security posture (implemented)

- **Quote replay bounds**: no future `at`, clamp to `observedAt`, TTL expiry.
- **Frozen pricing basis**: a later dataset curve change cannot reprice a snapshot.
- **Seller fixed at post time**: `payTo` comes from the snapshot, not the request.
- **No charge for failed delivery**: settle only after a `<400` handler response.
- **Spend guard**: dataset allowlist, per-buy cap, hourly budget for the server-side buyer.
- **Curve validation**: same bounds as the old Solidity registry; integer math cannot overflow.
- **Payload privacy**: payloads live in the server store, not at a public URI.
- **Atomic local store**: in-process mutex + atomic rename for the demo.
- **Optional seller admin token**: register/post routes can require a bearer token.

---

## 7. Trust model & honest caveats (must be stated, never papered over)

1. **Freshness is poster-attested (v1).** `observedAt`/`metaBlock` are asserted by the poster
   and not verified on-chain; a dishonest poster could claim a fresher age. `npm run verify`
   re-derives Chainlink and Arbitrum-gas payloads; HTTP sources are `UNVERIFIABLE`.
   Upgrade paths, weakest to strongest: (1) same-chain blockhash verification; (2) bonded
   reporter attestation; (3) an optimistic challenge window with slashing.
   **Do not claim trustless age until (1)/(3) ships.**
2. **The facilitator is a trust boundary.** It verifies the buyer's signature and pays gas. On
   mainnet, use a facilitator you trust or self-host one.
3. **Demand is wash-tradable.** A seller can buy their own snapshots to pump demand; the demo
   ships `maxMult = 1e18` (off).
4. **Liquidity is ours.** Until third-party publishers exist, every listed feed is seeded by us.
5. **Token association.** A recipient without association makes settlement fail with
   `TOKEN_NOT_ASSOCIATED_TO_ACCOUNT`; `npm run doctor` checks it.
6. **Single-process store.** The JSON order book is a demo store, not a distributed database.

---

## 8. Demo plan

Steal what makes a mechanism *felt*, not just read:

- **No wallet, click and watch.** Server-side Hedera buyer; a visitor buys with nothing
  installed.
- **The curve is the show.** The centerpiece is a snapshot's price ticking **down** live as its
  age grows — the thesis in one animation.
- **Both directions.** If demand is enabled, a congested feed's price **rises** to contrast with
  decay.
- **Legible receipts.** A four-step x402 receipt where each row is real: quote, raw 402
  challenge, Hedera transaction, delivered payload, with a HashScan link.
- **One honest failure.** Attempting to buy a STALE snapshot returns a real 410 — the limit is
  enforced, not decorative.
- **Machine buyers.** `npm run buy` and the MCP `buy` tool pay the 402 URL directly; no human,
  no dashboard.

Suggested seed feeds: ETH/USD spot (Chainlink), Arbitrum gas, Polymarket odds, HBAR/USD.

---

## 9. Tech stack

| Layer | Choice |
|---|---|
| Payments | x402 v2 `exact` scheme, `@x402/core` / `@x402/hedera` / `@x402/next` 2.28.x |
| Settlement | Hedera testnet/mainnet, HTS 6-dp USD token or Circle USDC, HBAR optional |
| Facilitator | `https://x402.org/facilitator` (testnet) or self-hosted |
| Contracts | None in this branch |
| Data | Chainlink, Arbitrum gas precompile, Polymarket Gamma, CoinGecko |
| Frontend | Next.js 16 + React 19 + Tailwind 4 |
| Agents | MCP server over the HTTP API |
| Language | TypeScript (app, lib, MCP, scripts) |
| Runtime state | Atomic JSON store (`.halflife/`), ledger rows per purchase |

---

## 10. Repository layout

```text
Halflife/
  app/                  # Next.js dashboard + x402 API
  lib/                  # @halflife/core: price, hedera, x402, server store/feeds
  mcp/                  # MCP server + client CLI
  scripts/              # setup, seed, ingest, seller, verify, buy, smoke, facilitator
  docs/                 # architecture, API, operations, trust, seller guide
  .halflife/            # runtime store (gitignored)
  Halflife.md           # what Halflife is, in plain language
  README.md             # operator/user documentation
  plan.md               # this file
```

---

## 11. Roadmap

| Phase | Scope | Status |
|---|---|---|
| **0 — x402 + Hedera** | exact scheme, quote freezing, order book, ledger | **DONE** |
| **1 — Live data** | four feeds, canonical payloads, provenance verification | **DONE** |
| **2 — Dashboard + keyless buy** | decay chart, four-step receipt, honest failure, seller panel | **DONE** |
| **3 — MCP** | discover/quote/challenge/buy/verify/books | **DONE** |
| **4 — Trust upgrades** | optimistic challenge + bond/slash for age | **PLANNED** |
| **5 — Mainnet** | mainnet facilitator, real USDC, ops hardening | **PLANNED** |
| **6 — Discovery** | HCS topic mirroring the registry; account-ID storefronts | **PLANNED** |
| **7 — Vintage market** | collections of aged snapshots with depth pricing | **PLANNED** |
| **8 — Sentinel agent** | x402 perception, analyst + risk officer, hard guardrails, HBAR prediction market, HCS-14 identity, HCS audit | **DONE** |

### Milestones / success criteria

- **M1:** a real snapshot is posted and bought through x402 on Hedera testnet, with a
  `PAYMENT-RESPONSE` receipt and a ledger row. **Met.**
- **M2:** a stranger with no wallet buys in one click from the dashboard. **Met** (server-side
  buyer).
- **M3:** an agent buys through the MCP server without a human. **Met** (MCP `buy`).
- **M4:** a false freshness claim is provably punished by the challenge mechanism. **Not yet.**
- **M5:** an autonomous agent pays for its own data and executes a DeFi action on Hedera.
  **Met** — Sentinel buys ETH/Polymarket snapshots over x402, stakes HBAR in `HalflifeMarket`,
  and writes the decision to HCS.
- **M6:** the agent has a verifiable identity and an auditable decision trail. **Met** — two
  HCS-14 AIDs, an HCS-11 profile, and `halflife.sentinel.audit/v1` messages on the audit topic.

### Phase 8 detail — Sentinel

The agent is intentionally split into deterministic and model-driven layers:

1. **Perception** buys the exact snapshots it needs through the real x402 paywall and records
   the facilitator transaction id, price, age and payload hash.
2. **Analyst** (LLM, with a deterministic fallback) estimates P(YES) and proposes a trade.
3. **Hard guardrails** reject stale data, thin edges, low confidence, oversized stakes, budget
   overruns, missing feeds and the kill switch.
4. **Risk officer** (a second agent with its own HCS-14 identity) can approve, veto or reduce;
   it cannot increase the stake or override a hard check.
5. **Execution** uses the Hedera SDK against `HalflifeMarket` (tinybar units).
6. **Audit** writes the decision, provenance, guardrail results, risk verdict and settlement to
   HCS, and keeps the full record locally.

The honest boundary: the prediction market is a demo venue resolved by its creator, not a
trustless oracle; the two agents are roles in one process; freshness is poster-attested in
Halflife v1. See `docs/sentinel.md`.

---

## 12. Open questions

- Which live feed should be the flagship demo? (ETH/USD has the most legible clock; HBAR/USD is
  the most on-theme.)
- Ship demand **on or off** for the demo narrative (currently: off).
- Mainnet facilitator: Blocky402, Ax402, or self-hosted?
- Should the seller's curve be editable after registration, or immutable like the old
  `updateCurve` path?
- How aggressively to pursue age verification before any real-money launch?

---

## 13. Non-goals (for now)

- No escrow, jobs, or refunds — that is the point of the order-book model.
- No on-chain trustless age verification yet (poster-attested v1).
- No custom Solidity contracts in this branch.
- No vintage/collection pricing live yet.
- No promises of external liquidity; the demo is seeded by us.
