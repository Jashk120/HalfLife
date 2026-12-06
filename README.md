# Halflife — data priced by measured staleness, settled with x402 on Hedera

Halflife is a pay-per-snapshot data market where **price decays with age**. Fresh data costs
more, stale data costs less, and the price is computed by a public curve — not negotiated.
Payments use **x402** (HTTP 402) and settle on **Hedera**. The data market itself has no custom
contracts; the Sentinel demo adds one small prediction-market contract for the agent to trade.

> The old `main-old` branch implemented the same mechanism with Solidity contracts on Arc.
> This branch keeps the economics and the product, replaces the contract layer with x402's
> `exact` scheme on Hedera, and turns delivery into a real paywall: the payload is served in
> the same HTTP request that settles payment.

## Halflife Sentinel — an agent that decides

**Sentinel** is an autonomous prediction-market agent built on this market. It pays for fresh
ETH / Polymarket / HBAR snapshots over x402, asks an LLM analyst for a probability, passes the
proposal through deterministic guardrails and a second risk-officer agent, stakes HBAR on an
on-chain market, and writes the full decision trail to HCS. It carries two HCS-14 identities
and an HCS-11 profile; ERC-8004 compatibility is documented, not faked.

```bash
npm run agent:deploy      # once: deploy HalflifeMarket
npm run agent:identity    # once: create HCS topics + publish the profile
npm run agent:cycle       # decide, pay for data, trade, audit
npm run dev               # dashboard at http://localhost:3000/sentinel
```

Read [docs/sentinel.md](docs/sentinel.md) for the architecture, [docs/identity.md](docs/identity.md)
for the HCS-14 / ERC-8004 assessment, and [docs/demo.md](docs/demo.md) for the five-minute demo.

## Documentation

| Read this | When you want to... |
|---|---|
| [Halflife.md](Halflife.md) | understand what Halflife is, in plain language |
| [docs/sentinel.md](docs/sentinel.md) | understand the autonomous agent and its decision loop |
| [docs/identity.md](docs/identity.md) | see the HCS-14 implementation and ERC-8004 path |
| [docs/demo.md](docs/demo.md) | record or run the five-minute demo |
| [docs/system-architecture.md](docs/system-architecture.md) | see the components, data model, and x402 flow |
| [docs/api.md](docs/api.md) | call the HTTP API or connect an MCP client |
| [docs/operations.md](docs/operations.md) | install, configure, run, and troubleshoot |
| [docs/trust-and-security.md](docs/trust-and-security.md) | understand the trust boundaries and limits |
| [docs/seller-guide.md](docs/seller-guide.md) | register a feed and publish snapshots |
| [docs/README.md](docs/README.md) | browse the documentation index |
| [plan.md](plan.md) | see build status and the roadmap |

The sections below are the full product and operator overview.

---

## 1. Thesis

Digital data is sold as a flat good: a query costs the same whether it is three seconds old or
three hours old. But the value of a data point is mostly **recency**. A trading agent pays for
an edge that exists only while the data is current, and that edge decays — often to zero —
within seconds. Flat pricing overcharges for old data, underprices fresh data, and forces every
buyer to guess a single "fresh enough" tier.

Halflife makes **staleness the price**. Every snapshot carries an objectively measurable age,
and a decaying curve turns that age into a price. The buyer sees exactly what they are paying
for and why. The curve is public and the price is fully determined at the moment of purchase.

The second-order effect is the point: because a seller is paid more for being fresher, the
incentive runs toward faster indexers and better feeds, and the price of freshness becomes an
**observable market number** instead of a private contract.

---

## 2. The mechanism

```text
price(age, demand) = decay(age) × demandMultiplier(demand) / 1e18
```

- **`decay(age)`** — monotonically decreasing, clamped at a `floor`. Two modes:
  - **linear**: `p0` falls to `floor` at `aMax`, then stays at `floor`.
  - **smooth halving**: `p0` halves every `halfLife` seconds, with piecewise-linear
    interpolation inside each period so the curve is continuous (not a staircase):
    `k = age / halfLife`, `r = age % halfLife`,
    `value = (p0 >> k) * (2·halfLife - r) / (2·halfLife)`.
- **`demandMultiplier(demand)`** — a congestion term: exactly `1e18` at or below `baseline`,
  rising linearly above it (`1e18 + k·(demand - baseline)`), capped at `maxMult`. Demand is a
  **time-decayed EMA of purchases** (no epoch resets). **Off in the demo** (`maxMult = 1e18`).
- **Units** — prices are atomic units of the settlement asset (6 decimals for HLFUSD/USDC).
  Age is seconds. The multiplier is 1e18 fixed point. All math is integer / fixed point; no
  floating point on the price path.

### Worked example

Dataset: `p0 = 2.00`, `floor = 0.20`, `aMax = 86_400` (24h), linear.

A snapshot is posted with `observedAt = T` and bought at `T + 43_200` (12h old):

1. `decay = 2.00 - (2.00 - 0.20) × 43_200 / 86_400 = 1.10`
2. `demandMultiplier = 1.0` (demo) → `price = 1.10 HLFUSD`
3. The buyer is charged exactly `1.10`; x402 transfers it to the snapshot's seller.

There is no escrow, no job, no settle/refund path — nothing is promised, so nothing needs
refunding. *The price is the guarantee.*

---

## 3. The chosen market model — a posted-snapshot order book

| | Request / escrow model | **Posted-snapshot order book (chosen)** |
|---|---|---|
| Seller | fetches on demand, after payment | **posts** snapshots up front |
| Price known at purchase? | no — final age is unknown when money moves | **yes** — the snapshot exists with a committed `observedAt` |
| Machinery | escrow + ceiling + settle + refund | **one x402 request** |

Because the snapshot exists before the purchase and its source timestamp is committed, its age
is knowable at purchase, so the price is exact. The register is the order book: publishers post
snapshots, and buyers take them at the current price. Snapshots past their freshness limit
cannot be bought.

---

## 4. Architecture

```text
                 ┌──────────────────────────────────────────────────────────┐
                 │ Data sources                                             │
                 │ Chainlink ETH/USD · Arbitrum gas · Polymarket · CoinGecko  │
                 └──────────────────────┬───────────────────────────────────┘
                                        │ publisher posts (payload, observedAt, metaBlock)
                                        ▼
   ┌────────────────────────────────────────────────────────────────────────────┐
   │ Halflife server (Next.js)                                                   │
   │                                                                            │
   │  dataset registry + snapshot order book + ledger   (JSON store, atomic)     │
   │  price(age, demand) — frozen curve/demand basis per snapshot                │
   │                                                                            │
   │  GET /api/quote/:id          free quote, freezes price at ?at=              │
   │  GET /api/data/:id?at=...    x402-protected payload (402 → pay → 200)       │
   └───────────────┬───────────────────────────────────────────────┬────────────┘
                   │ 402 Payment Required                          │ payload + PAYMENT-RESPONSE
                   ▼                                               │
   ┌───────────────────────────────┐                               │
   │ x402 exact scheme (v2)        │                               │
   │ network: hedera:testnet       │                               │
   │ asset:   HTS token 0.0.x      │                               │
   │ payTo:   snapshot seller      │                               │
   │ extra:   { feePayer }         │                               │
   └───────────────┬───────────────┘                               │
                   │ partially signed Hedera TransferTransaction  │
                   ▼                                               │
   ┌───────────────────────────────┐                               │
   │ x402 facilitator              │  co-signs as fee payer,       │
   │ x402.org (testnet) or         │  submits, waits for consensus │
   │ self-hosted (mainnet)         │                               │
   └───────────────┬───────────────┘                               │
                   │ Hedera consensus                              │
                   ▼                                               │
   ┌───────────────────────────────┐                               │
   │ Hedera                        │  token transfer buyer→seller  │
   │ mirror node + HashScan        │  receipt / transaction id     │
   └───────────────────────────────┘                               │
                                                                   ▼
                                                   browser / agent / MCP client
```

### 4.1 x402 exact on Hedera

- **Scheme**: `exact`, x402 version 2.
- **Network**: `hedera:testnet` (or `hedera:mainnet`).
- **Asset**: any HTS fungible token (`0.0.x`) or native HBAR (`0.0.0`, tinybars). The demo
  creates a 6-decimal HTS token (`HLFUSD`) so prices stay USD-denominated without a Circle
  faucet. Real Circle USDC works too: `0.0.429274` testnet, `0.0.456858` mainnet.
- **Authorization**: not EIP-3009. The buyer builds a Hedera `TransferTransaction`, sets
  `transactionId.accountId` to the facilitator's fee payer, partially signs it, and sends it
  base64-encoded in the payment payload. The facilitator co-signs as fee payer, submits, and
  waits for a `SUCCESS` receipt.
- **Headers**: `PAYMENT-REQUIRED` (402 challenge), `PAYMENT-SIGNATURE` (signed payload),
  `PAYMENT-RESPONSE` (settlement receipt). All are base64 JSON.
- **Facilitator**: `https://x402.org/facilitator` covers `hedera:testnet` today. For mainnet,
  use Blocky402/Ax402 or run `npm run facilitator` with your own funded fee payer.

### 4.2 Why quotes carry `?at=`

x402 `exact` requires the amount in the payment payload to match the amount in the challenge.
Halflife's price changes every second, so a naive implementation would quote at `T`, let the
buyer sign, and then fail verification because the retry recomputed a different price at
`T + 3s`.

Every paid URL therefore carries a quote timestamp:

```text
GET /api/data/42?at=1792929324
```

The server computes the price from `observedAt` and that fixed `at`, so the challenge and the
retry are identical. Rules:

- `at` may not be in the future beyond a 5-second clock skew.
- `at` is clamped up to `observedAt` (you cannot buy "younger than posted").
- a quote expires after `HALFLIFE_QUOTE_TTL_SECONDS` (default 300s).
- a stale snapshot at that `at` returns **410 STALE** before any payment challenge.
- if `at` is omitted, the server uses a stable 5-minute bucket so a retry still matches; the
  dashboard/CLI/MCP always include an exact `at`.

### 4.3 The paywall now holds

In `main-old`, the snapshot stored a public `payloadURI`, so anyone could fetch the payload
without paying. Here the payload lives only in the server's private store. The only route that
returns it is `/api/data/:id`, wrapped by x402. The handler runs after payment verification and
settlement happens only after a successful response; a non-payer receives `402` with no payload.
This closes the old "paywall may not hold" caveat.

### 4.4 Receipts and books

- The `PAYMENT-RESPONSE` header contains the Hedera transaction id, payer, network, and asset.
- The server records a ledger row in an `onAfterSettle` hook: snapshot, dataset, payer, age,
  price, transaction id, quote timestamp, payload hash.
- `GET /api/books` returns the ledger with HashScan and mirror-node links.
- `npm run verify -- <snapshotId>` re-derives the payload hash from the live source
  (Chainlink round / Arbitrum gas precompile) and reports `VERIFIED`, `MISMATCH`, or
  `UNVERIFIABLE` for attested-only HTTP sources.

---

## 5. Repository layout

```text
Halflife/
  app/                      Next.js dashboard + API
    src/app/page.tsx        live decay chart, snapshots, buy receipt, agent, seller panel
    src/app/sentinel/       autonomous agent dashboard (decision, guardrails, HCS feed)
    src/app/api/
      agent/state/          read-only snapshot of agent state + HCS audit
      market/               datasets + snapshots + live prices + accounts
      quote/[snapshotId]/   free quote (freezes ?at=)
      data/[snapshotId]/    x402-protected payload delivery
      buy/                  server-side keyless buyer
      books/                x402 purchase ledger
      agent/                LLM purchasing agent (opencode)
      seller/               seller datasets, register, post
      health/               facilitator/account/token health
  lib/                      @halflife/core
    src/price.ts            integer curve math + demand EMA
    src/hedera.ts           CAIP-2 ids, mirror node, HashScan, fee payer
    src/x402.ts             x402 v2 Hedera client, challenge/receipt decoding
    src/server/store.ts     atomic order book + ledger + quotes + ingestion
    src/server/feeds.ts     canonical payload builders for live sources
  agent/                    @halflife/agent — Sentinel
    src/hcs14.ts            canonical AID + UAID derivation and verification
    src/identity.ts         HCS-14 identities, HCS-11 profile, topics
    src/perception.ts       x402 purchases + signal extraction
    src/strategy.ts         analyst prompt, JSON parsing, deterministic fallback
    src/risk.ts             hard guardrails + risk-officer review
    src/chain.ts            reads via viem, writes via the Hedera SDK (tinybars)
    src/audit.ts            HCS decision-audit schema and verification
    src/cycle.ts            the full loop; src/cli.ts is the operator surface
  contracts/                HalflifeMarket.sol + Foundry tests
  mcp/                      MCP server (tools over the app API)
  scripts/                  setup, seed, ingest, seller, verify, buy, smoke, facilitator,
                            deploy-agent-contract, agent-demo
  plan.md                   build plan and roadmap
  .halflife/                runtime store (datasets, snapshots, ledger) — gitignored
```

---

## 6. Quickstart

### 6.1 Install

```bash
npm install
```

### 6.2 Hedera testnet setup

```bash
cp .env.example .env.local
# put HEDERA_ACCOUNT_ID + HEDERA_PRIVATE_KEY (ECDSA, 0x…) in .env.local
npm run setup
```

`npm run setup` creates a dedicated buyer account, seller account, and a 6-decimal HTS token
(`HLFUSD`), funds the buyer, and writes the rest of `.env.local`. It is idempotent; `--reset`
creates fresh accounts/token.

If you already have funded buyer/seller accounts and a token, set them manually:

```bash
HALFLIFE_BUYER_ACCOUNT_ID=0.0.x
HALFLIFE_BUYER_PRIVATE_KEY=0x…
HALFLIFE_SELLER_ACCOUNT_ID=0.0.y
HALFLIFE_SELLER_PRIVATE_KEY=0x…
HALFLIFE_ASSET_ID=0.0.z
HALFLIFE_ASSET_SYMBOL=HLFUSD
HALFLIFE_ASSET_DECIMALS=6
```

Both accounts must be associated with the token (the setup script uses unlimited automatic
associations). The facilitator pays Hedera gas, so the buyer only needs token balance.

### 6.3 Seed, ingest, run

```bash
npm run seed          # register the four demo feeds
npm run ingest        # fetch live sources and post one snapshot each
npm run dev           # dashboard on http://localhost:3000
```

In another terminal:

```bash
npm run doctor        # facilitator, accounts, association, freshness
npm run smoke         # quote → 402 → Hedera settlement → delivery → ledger
```

### 6.4 Agent-native purchase

```bash
npm run buy -- <snapshotId>   # pays the 402 URL directly with the buyer key
```

This is the important x402 path: the script never calls `/api/buy`; it pays the protected URL
and reads `PAYMENT-RESPONSE` itself.

### 6.5 MCP

```bash
npm run mcp:http      # http://127.0.0.1:4100/mcp
npm run mcp:client -- list_datasets
```

Tools: `health`, `list_datasets`, `get_dataset`, `get_curve`, `quote`, `list_snapshots`,
`get_payment_challenge`, `buy`, `verify_purchase`, `get_books`.

The repo also registers this server as a project-local OpenCode MCP server in `opencode.json`,
so the agent sees the same tools (including `buy`) under the `halflife` namespace.

### 6.6 Seller loop

```bash
npm run seller        # fetch each feed every SELLER_INTERVAL_MS and post changed payloads
```

The seller loop skips a post when the canonical payload hash is unchanged, so "nothing new
happened" is distinguishable from "we failed to publish".

---

### 6.7 Sentinel agent

```bash
npm run agent:deploy          # deploy HalflifeMarket (testnet)
npm run agent:identity        # create the identity + audit topics
npm run agent:cycle           # one full decision cycle
npm run agent:cycle -- --no-llm
npm run agent:status
npm run agent -- verify
```

The agent defaults to the buyer account. It pays for snapshots with that key over x402, so it
needs a small HBAR balance and a HLFUSD association (the `npm run doctor` check covers both).
See [docs/operations.md](docs/operations.md) for the full agent configuration table.

## 7. Configuration

| Variable | Purpose |
|---|---|
| `HALFLIFE_NETWORK` | `hedera:testnet` or `hedera:mainnet` |
| `HALFLIFE_FACILITATOR_URL` | x402 facilitator base URL |
| `HALFLIFE_PUBLIC_BASE_URL` | public URL used in quote `payUrl`s |
| `HEDERA_ACCOUNT_ID` / `HEDERA_PRIVATE_KEY` | operator used by `npm run setup` |
| `HALFLIFE_BUYER_ACCOUNT_ID` / `HALFLIFE_BUYER_PRIVATE_KEY` | server-side payer |
| `HALFLIFE_SELLER_ACCOUNT_ID` / `HALFLIFE_SELLER_PRIVATE_KEY` | payee/publisher |
| `HALFLIFE_ASSET_ID` | HTS token id, or `0.0.0` for HBAR |
| `HALFLIFE_ASSET_SYMBOL` / `HALFLIFE_ASSET_DECIMALS` | display + atomic units |
| `HALFLIFE_QUOTE_TTL_SECONDS` | quote lifetime (default 300) |
| `HALFLIFE_QUOTE_FUTURE_SKEW_SECONDS` | allowed future clock skew (default 5) |
| `HALFLIFE_DEMAND_ENABLED` | enable the demand multiplier (default false) |
| `HALFLIFE_ALLOWED_DATASETS` | server-side buyer allowlist |
| `HALFLIFE_MAX_BUY_USD` / `HALFLIFE_HOURLY_BUDGET_USD` | spend guard |
| `HALFLIFE_HBAR_USD` | USD→HBAR conversion when asset is `0.0.0` |
| `HALFLIFE_SELLER_ADMIN_TOKEN` | optional bearer token for register/post routes |
| `HALFLIFE_DATA_DIR` | local runtime store directory (default `.halflife`) |
| `MONGODB_URI` / `MONGODB_DB` | MongoDB Atlas store (enables multi-instance/Vercel) |
| `CRON_SECRET` | bearer token for `/api/cron/ingest` |
| `HEDERA_FACILITATOR_ACCOUNT_ID` / `_PRIVATE_KEY` | self-hosted facilitator fee payer |

---

## 8. API

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/market` | datasets, snapshots, live prices, accounts, facilitator |
| `GET` | `/api/quote/:snapshotId?at=` | free quote; freezes the price at `at` |
| `GET` | `/api/data/:snapshotId?at=` | **x402-protected** payload |
| `POST` | `/api/buy` | server-side buyer; `{snapshotId, maxPriceUsd?}` |
| `GET` | `/api/books` | purchase ledger (`limit`, `snapshotId`, `buyer`, `datasetId`) |
| `POST` | `/api/agent` | LLM chooses a snapshot and pays |
| `GET` | `/api/seller` | seller datasets + latest snapshots |
| `POST` | `/api/seller/register` | add a dataset (name, symbol, feedUrl, curve, maxAge) |
| `POST` | `/api/seller/post` | fetch and post one snapshot |
| `GET` | `/api/agent/state` | read-only agent state: identity, decisions, guardrails, HCS audit, markets |
| `GET` | `/api/health` | facilitator, fee payer, balances, association, counts |

`/api/data/:id` is a real x402 resource: a plain `curl` gets `402 Payment Required` plus a
base64 `PAYMENT-REQUIRED` header. Any x402 v2 client that supports `hedera:testnet` can pay it.

---

## 9. Security posture

- **Frozen pricing basis.** Each snapshot copies its dataset's curve + demand parameters at
  post time. A later dataset curve change cannot reprice an already-posted snapshot.
- **Seller fixed at post time.** The snapshot stores the dataset payee; `payTo` is read from
  the snapshot, never from the buyer's request.
- **No charge for failed delivery.** x402 `withX402` verifies payment, runs the handler, and
  settles only when the handler returns `<400`. Stale/missing payloads do not settle.
- **Quote replay bounds.** `at` cannot be in the future, cannot predate the snapshot, and
  expires after the quote TTL. An older `at` can only make the snapshot look *younger* and
  therefore more expensive, never cheaper.
- **Spend guard.** The server-side buyer enforces a dataset allowlist, a per-buy cap, and an
  hourly budget. This is a demo safety rail, not a substitute for wallet policy.
- **No protocol fee in v1.** x402 `exact` pays the seller directly; the old 2% treasury fee is
  intentionally absent. A fee would require a split the exact scheme does not express.
- **Parameter validation.** Curve bounds mirror the old Solidity registry (`halfLife > 0`,
  `floor <= p0`, `p0 <= 2^128`, `maxMult <= 2^64`, `k <= 1e24`, linear `aMax > 0`), so the
  integer price path cannot be bricked by overflow.
- **Pluggable store.** Without `MONGODB_URI` the demo uses a single-process JSON store with
  an in-process mutex and atomic rename. With `MONGODB_URI` the market uses MongoDB Atlas:
  one document plus a payloads collection, committed with optimistic `rev` concurrency.

---

## 10. Trust model and honest caveats

1. **Freshness is poster-attested (v1).** `observedAt` and `metaBlock` are asserted by the
   publisher and not verified on-chain. A dishonest publisher could claim a fresher age.
   `npm run verify` re-derives Chainlink and Arbitrum-gas payloads from the source; HTTP
   sources are labeled `UNVERIFIABLE`. Upgrade paths, weakest to strongest:
   (1) same-chain blockhash verification binding a block to its timestamp; (2) signed reporter
   attestation by a bonded party; (3) an optimistic challenge window with slashing.
   **Do not claim trustless age until (1)/(3) ships.**
2. **The facilitator is a trust boundary.** On testnet, `x402.org` verifies the buyer's
   signature and pays gas. On mainnet, use a facilitator you trust, or self-host one. The
   facilitator never takes custody of the payment amount (the spec requires the fee payer to
   never be a net sender), but it does submit the transaction.
3. **Demand is wash-tradable.** A seller can buy their own snapshots to pump demand. The demo
   ships `maxMult = 1e18` (off). Enable only with a non-zero cost and treat it as experimental.
4. **Liquidity is ours.** Until third-party publishers exist, every listed feed is seeded by us.
5. **Hedera token association.** A recipient without association (and without automatic
   associations) makes settlement fail with `TOKEN_NOT_ASSOCIATED_TO_ACCOUNT`. `npm run doctor`
   checks this before a demo.
6. **Single-process store.** The JSON order book is not a distributed database. It is honest
   for a demo, not for a multi-region deployment.

---

## 11. Migration from `main-old` (Arc + Solidity)

| Old (Arc/Solidity) | New (x402/Hedera) |
|---|---|
| `DatasetRegistry.sol` | dataset records in `.halflife/store.json` |
| `FreshnessRegister.sol` order book | snapshot records with frozen curve/demand |
| `HalflifeMarket.buy` | `GET /api/data/:id` x402 exact payment |
| `Purchased` event | ledger row written in `onAfterSettle` |
| `migrate()` FRESH→STALE | freshness computed from `age > limit` (no transaction) |
| USDC on Arc + approvals | HTS token transfer, facilitator pays gas |
| Circle developer wallets | Hedera ECDSA keys (server-side buyer for the demo) |
| On-chain `payloadURI` leak | private server store; payload only after settlement |
| Protocol fee / treasury | none in v1 (exact pays seller directly) |
| ENS storefronts | future: HCS registry/attestation topic |

---

## 12. Roadmap

| Phase | Scope | Status |
|---|---|---|
| **0 — x402 + Hedera** | exact scheme, quote freezing, order book, ledger, dashboard, MCP, docs | **DONE** |
| **1 — Live data** | Chainlink, Arbitrum gas, Polymarket, HBAR/USD ingestion + provenance verify | **DONE** |
| **2 — Seller UX** | register/post panel, seller loop, balance/association health | **DONE** |
| **3 — Trust upgrades** | optimistic challenge + bond/slash for age claims | **PLANNED** |
| **4 — Mainnet** | Blocky402/Ax402 or self-hosted facilitator, real USDC, operational hardening | **PLANNED** |
| **5 — Discovery** | HCS topic mirroring the registry; account-ID storefronts | **PLANNED** |
| **6 — Vintage market** | collections of aged snapshots with depth-based pricing | **PLANNED** |
| **7 — Sentinel agent** | x402 perception, LLM analyst + risk officer, hard guardrails, HBAR market, HCS-14 identity + audit | **DONE** |

### Milestones

- **M1:** a real snapshot is posted and bought through x402 on Hedera testnet, with a
  `PAYMENT-RESPONSE` receipt and a ledger row. **Met.**
- **M2:** a stranger with no wallet buys in one click from the dashboard. **Met** (server-side
  buyer).
- **M3:** an agent buys through MCP without a human. **Met** (MCP `buy` tool).
- **M4:** a false freshness claim is provably punished. **Not yet.**
- **M5:** an autonomous agent pays for its own data and executes a DeFi action on Hedera. **Met**
  (Sentinel: x402 snapshots → HBAR stake → HCS audit).
- **M6:** the agent has a verifiable on-chain identity and an auditable decision trail. **Met**
  (HCS-14 AIDs + HCS-11 profile + `halflife.sentinel.audit/v1` messages).

---

## 13. Open questions

- Which live feed should be the flagship demo? (ETH/USD has the most legible clock; HBAR/USD is
  the most on-theme.)
- Ship demand on or off for the narrative? (Currently off.)
- Mainnet facilitator: Blocky402, Ax402, or self-hosted?
- Should the seller's price curve be editable in the UI, or only at registration?
- How aggressively to pursue age verification before any real-money launch?

## 14. Non-goals

- No escrow, jobs, or refunds — that is the point of the order-book model.
- No on-chain trustless age verification yet (poster-attested v1).
- No custom Solidity in this branch.
- No promises of external liquidity; the demo is seeded by us.
- No multi-tenant auth model in v1 (single seller + optional admin token).
