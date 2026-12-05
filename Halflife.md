# What is Halflife?

Halflife is a market for data where **the price is a function of how stale the data is**.

Fresh data costs more. Older data costs less. The price is computed by a public, deterministic
curve, and it is paid per snapshot over **x402** on **Hedera**. There is no negotiation, no
subscription, no escrow, and no custom smart contract in this branch.

> **One sentence:** Halflife turns staleness into a price and lets an HTTP request pay it.

---

## 1. The problem with flat data pricing

Most data APIs charge the same amount for a quote whether the underlying observation is three
seconds old or three hours old. That is a bad fit for machine buyers:

- A trading agent only cares about the newest observation; older data has less value.
- A backtest or research job may happily buy older data at a discount.
- A single "fresh enough" tier forces every buyer to overpay for recency they do not need, or
  underpay for recency they do need.

The value of a data point is mostly **recency**, and recency is measurable. Halflife makes that
measurement the price.

---

## 2. The core idea

Every snapshot has an `observedAt` timestamp. At purchase time, its age is:

```text
age = quoteTime - observedAt
```

The price is:

```text
price(age, demand) = decay(age) * demandMultiplier(demand) / 1e18
```

`decay(age)` is monotonically decreasing and clamped at a floor. Two modes are supported:

### Linear decay

```text
p0 falls to floor at aMax, then stays at floor.
```

### Smooth halving

```text
k = age / halfLife
r = age % halfLife
value = (p0 >> k) * (2 * halfLife - r) / (2 * halfLife)
```

The piecewise-linear interpolation inside each halving period keeps the curve continuous
instead of a staircase.

`demandMultiplier(demand)` is an optional congestion term. It is exactly `1e18` at or below a
baseline, rises linearly above it, and is capped. Demand is a time-decayed EMA of purchases.
**It is off in the demo** (`maxMult = 1e18`) because a seller can wash-trade their own demand.

All price math is integer / fixed point. No floating point is used on the price path.

### Worked example

A dataset has `p0 = 2.00`, `floor = 0.20`, `aMax = 86,400` seconds (24 hours), linear decay.

A snapshot is posted at `T` and bought at `T + 43,200` (12 hours old):

```text
decay = 2.00 - (2.00 - 0.20) * 43,200 / 86,400
      = 1.10
demandMultiplier = 1.0
price = 1.10 HLFUSD
```

The buyer pays exactly `1.10`; x402 transfers it to the snapshot's seller.

---

## 3. Why a posted-snapshot order book

There are two ways to sell a time-sensitive observation:

| | Request / escrow model | Posted-snapshot order book |
|---|---|---|
| Seller | fetches after payment | **posts snapshots up front** |
| Price known at purchase? | no, final age is unknown | **yes, the snapshot exists with a committed timestamp** |
| Machinery | escrow, ceiling, settle, refund | **one x402 request** |

Halflife uses the **posted-snapshot order book**. A publisher posts a snapshot with its payload,
hash, source block, and `observedAt`. The snapshot freezes its pricing basis at post time:
curve, demand parameters, freshness limit, and seller. A buyer can therefore know the exact
price before paying.

Snapshots past their freshness limit are **STALE** and cannot be bought. There is no migration
transaction; staleness is computed from `age > limit`.

---

## 4. How a purchase works

1. **A seller registers a dataset.** The dataset has a feed URL, a price curve, a freshness
   limit, and a Hedera payee account.
2. **The seller posts a snapshot.** The server fetches the feed, canonicalizes the payload,
   hashes it with keccak256, and stores it privately. The snapshot freezes the curve, demand
   parameters, `maxAge`, and seller.
3. **A buyer asks for a quote.** `GET /api/quote/:snapshotId` returns the age, price, asset,
   `payTo`, facilitator fee payer, and a paid URL containing `?at=<quoteTime>`.
4. **The buyer requests the paid URL.** `GET /api/data/:snapshotId?at=...` returns
   `402 Payment Required` with a `PAYMENT-REQUIRED` challenge.
5. **The buyer signs a Hedera transfer.** For the x402 `exact` scheme, the buyer builds a
   partially signed Hedera `TransferTransaction` for the exact quoted amount and retries with a
   `PAYMENT-SIGNATURE` header.
6. **The facilitator settles.** The facilitator verifies the buyer's signature, co-signs as the
   fee payer, submits the transfer, and waits for consensus.
7. **The payload is delivered.** The protected handler returns the payload in the same HTTP
   response, with a `PAYMENT-RESPONSE` receipt. A ledger row records the purchase.

The payload is private server state. A non-payer receives `402` and no payload. A stale snapshot
returns `410` before any payment challenge is issued.

---

## 5. Why the quote carries `?at=`

x402 `exact` compares the amount in the signed payment payload to the amount in the challenge.
Halflife's price changes every second, so a naive implementation would quote at `T`, let the
buyer sign, then fail on retry at `T + 3s` because the server recomputed a different price.

Every paid URL therefore carries a fixed quote timestamp:

```text
GET /api/data/42?at=1792929324
```

The server computes both the challenge and the retry from that timestamp. The quote rules are:

- `at` cannot be in the future beyond a small clock skew (default 5 seconds).
- `at` is clamped up to `observedAt`; a buyer cannot buy "younger than posted".
- A quote expires after the configured TTL (default 300 seconds).
- If `at` is omitted on a paid URL, a stable 5-minute bucket is used so a retry still matches.
- A stale snapshot at that `at` returns `410 STALE` with no payment challenge.

This is the central design decision of the x402 migration.

---

## 6. What x402 and Hedera do here

- **x402** is the HTTP payment protocol: the server returns `402` with a machine-readable
  challenge, the client pays, and the client retries with proof of payment.
- **Hedera** is the settlement network. The demo uses an HTS fungible token with 6 decimals
  (`HLFUSD`) so prices stay USD-denominated. Circle USDC and native HBAR are also supported.
- **The exact scheme** on Hedera does not use EIP-3009. The buyer builds a Hedera
  `TransferTransaction`, sets the transaction ID account to the facilitator fee payer,
  partially signs it, and sends it base64-encoded. The facilitator co-signs and submits.
- **The facilitator pays network gas.** The buyer only needs the settlement asset (plus enough
  HBAR if it is the payer of record; the demo setup funds both accounts).
- **There is no protocol fee in v1.** The exact scheme pays the seller directly.

Relevant HTTP headers:

| Header | Direction | Meaning |
|---|---|---|
| `PAYMENT-REQUIRED` | server → client | base64 JSON `402` challenge |
| `PAYMENT-SIGNATURE` | client → server | base64 JSON signed payment payload |
| `PAYMENT-RESPONSE` | server → client | base64 JSON settlement receipt |

---

## 7. What is implemented in this repository

| Surface | Status |
|---|---|
| Integer decay math: linear + smooth halving + floor | Done |
| Demand EMA and multiplier (off by default) | Done |
| Dataset registry and snapshot order book | Done |
| Frozen pricing basis per snapshot | Done |
| Quote freezing with `?at=` and TTL | Done |
| x402 `exact` on Hedera testnet | Done, live purchases verified |
| HTS 6-decimal USD token setup | Done |
| Private payload delivery after settlement | Done |
| Purchase ledger with HashScan and mirror-node links | Done |
| Dashboard with live decay chart and 4-step receipt | Done |
| Seller registration and posting panel | Done |
| MCP server with real `buy` tool | Done |
| Direct agent-native x402 buyer script | Done |
| Provenance verification for Chainlink and Arbitrum gas | Done |
| Self-hosted facilitator option | Done |
| Mainnet deployment | Not done; testnet only |
| Trustless freshness attestation | Not done; poster-attested |

### Live demo feeds

| Feed | Source | Verification |
|---|---|---|
| ETH/USD Spot | Chainlink on Arbitrum | `VERIFIED` by re-reading the round |
| Arbitrum Gas Oracle | Arbitrum gas precompile | `VERIFIED` by re-reading the block |
| Polymarket Top Odds | Polymarket Gamma API | `UNVERIFIABLE` (attested) |
| HBAR/USD Spot | CoinGecko | `UNVERIFIABLE` (attested) |
| Seller-registered feeds | Yahoo chart or generic HTTP JSON | `UNVERIFIABLE` (attested) |

---

## 8. What Halflife is not

- It is **not** a request/escrow market. Sellers post snapshots before buyers arrive.
- It is **not** a trustless oracle. Freshness is asserted by the publisher in v1.
- It is **not** a custom smart-contract protocol in this branch. There is no Solidity.
- It is **not** a subscription or a flat API. Each purchase is one snapshot.
- It is **not** production infrastructure. The demo store is a single-process JSON file.

---

## 9. Trust caveats you must repeat honestly

1. **Freshness is poster-attested.** The publisher asserts `observedAt`. A dishonest publisher
   could claim a fresher age. Chainlink and Arbitrum gas can be re-derived; HTTP sources cannot.
2. **The facilitator is a trust boundary.** It verifies the payment and submits the transfer.
   Use one you trust, or self-host it.
3. **Demand is wash-tradable.** Keep the multiplier off unless you add a cost or a better
   identity mechanism.
4. **Liquidity is ours.** The listed feeds are seeded by the demo operator until third-party
   sellers arrive.
5. **Token association matters.** A recipient without a token association makes settlement fail.
   `npm run doctor` checks it.
6. **The store is single-process.** The JSON order book is honest for a demo, not a distributed
   database.

See [docs/trust-and-security.md](docs/trust-and-security.md) for the full model.

---

## 10. Glossary

| Term | Meaning |
|---|---|
| **Snapshot** | One immutable observation with a payload, hash, source block, and `observedAt`. |
| **Dataset** | A feed definition: source, curve, `maxAge`, publisher, and payee. |
| **Age** | `quoteTime - observedAt`, in seconds. |
| **Fresh / Stale** | Fresh means `age <= maxAge` and the dataset is active; otherwise stale. |
| **Quote** | A frozen price at a specific `at` timestamp. |
| **Exact scheme** | x402 payment scheme where the signed amount must equal the challenge amount. |
| **Facilitator** | Service that verifies the payment, co-signs as fee payer, and submits the transfer. |
| **Payee** | The Hedera account that receives the purchase amount. |
| **Ledger** | The local record of settled purchases, keyed by transaction ID. |
| **HTS** | Hedera Token Service; the demo's settlement asset is an HTS token. |

---

## 11. Read next

- [docs/system-architecture.md](docs/system-architecture.md) — components, data flow, and design tradeoffs.
- [docs/api.md](docs/api.md) — HTTP and MCP reference.
- [docs/operations.md](docs/operations.md) — setup, run, verify, troubleshoot.
- [docs/trust-and-security.md](docs/trust-and-security.md) — threat model and honest limits.
- [docs/seller-guide.md](docs/seller-guide.md) — how to register and publish a feed.
- [README.md](README.md) — the full product and operator overview.
- [plan.md](plan.md) — build status and roadmap.
