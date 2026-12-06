# Architecture

This document explains how Halflife is put together, why the x402 quote is frozen, where the
trust boundaries are, and which failure modes the implementation accepts.

## 1. Goals and constraints

**Goals**

- Price one data snapshot by its measured age, deterministically and in integer math.
- Settle each purchase over x402 on Hedera, with no custom contracts.
- Deliver the payload only after payment is verified and settled.
- Give a human, an agent, and an MCP client the same market.
- Keep the demo runnable on Hedera testnet without a wallet extension.

**Constraints**

- x402 `exact` requires the signed amount to equal the challenge amount.
- A price that changes every second cannot be quoted twice without freezing time.
- Hedera has no EIP-3009; authorization is a partially signed `TransferTransaction`.
- The demo store is a single JSON file, not a distributed database.
- Freshness is asserted by the publisher in v1.

## 2. System context

```text
Data sources
  Chainlink ETH/USD (Arbitrum)
  Arbitrum gas precompile
  Polymarket Gamma
  CoinGecko HBAR/USD
  seller Yahoo / generic HTTP
        |
        | fetch + canonical JSON + keccak256
        v
Publisher / seller loop
        |
        | dataset registration + snapshot posting
        v
+--------------------------------------------------------------+
| Halflife server (Next.js)                                     |
|                                                              |
|  dataset registry          snapshot order book               |
|  frozen curve/demand       private payload store             |
|  quote engine              purchase ledger                    |
|                                                              |
|  GET /api/quote/:id?at=    free quote                         |
|  GET /api/data/:id?at=     x402-protected payload             |
|  POST /api/buy             server-side keyless buyer          |
|  GET /api/books            receipts + explorer links          |
+----------------------------+---------------------------------+
                             |
                             | 402 challenge / PAYMENT-SIGNATURE
                             v
+--------------------------------------------------------------+
| x402 exact scheme (v2) on Hedera                              |
|  network: hedera:testnet | hedera:mainnet                     |
|  asset:   HTS token or HBAR                                   |
|  payTo:   snapshot seller                                     |
|  extra:   { feePayer }                                        |
+----------------------------+---------------------------------+
                             |
                             | partially signed transfer
                             v
+--------------------------------------------------------------+
| Facilitator                                                    |
|  x402.org (testnet) or self-hosted                             |
|  verifies payer signature, co-signs as fee payer, submits     |
+----------------------------+---------------------------------+
                             |
                             v
+--------------------------------------------------------------+
| Hedera                                                         |
|  HTS transfer buyer -> seller                                 |
|  consensus receipt + mirror node + HashScan                   |
+--------------------------------------------------------------+
```

## 3. Component inventory

| Component | Location | Responsibility |
|---|---|---|
| Domain types | `lib/src/types.ts` | Curve, demand, dataset, snapshot, quote, receipt, ledger shapes. |
| Price math | `lib/src/price.ts` | Linear and smooth-halving decay, demand EMA, bounds validation, formatting. |
| Config | `lib/src/env.ts` | Repo-root discovery, `.env.local` loading, validated runtime config. |
| Hedera helpers | `lib/src/hedera.ts` | CAIP-2 ids, mirror node, HashScan, fee payer discovery, balances. |
| x402 client | `lib/src/x402.ts` | Hedera `exact` client, challenge/receipt decoding, `buyWithX402`. |
| Feed adapters | `lib/src/server/feeds.ts` | Canonical JSON, hashing, Chainlink, Arbitrum gas, Polymarket, CoinGecko, Yahoo, HTTP. |
| Market store | `lib/src/server/store.ts` | Datasets, snapshots, quotes, ledger, demand, guard, ingestion, verification. |
| Server errors | `lib/src/server/errors.ts` | `HalflifeError` with HTTP status, code, and optional details. |
| x402 resource server | `app/src/lib/x402-server.ts` | Dynamic price/payTo, `withX402`, ledger hook, buyer bundle. |
| Purchase orchestration | `app/src/lib/buy.ts` | Quote, guard, pay, receipt, ledger confirmation, 4-step result. |
| Agent client | `app/src/lib/llm.ts` | Direct OpenCode Go OpenAI-compatible client; no local server. |
| Dashboard | `app/src/app/page.tsx` | Live decay chart, snapshots, receipt, books, seller and agent panels. |
| MCP server | `mcp/src/server.ts` | 10 tools over stdio and Streamable HTTP. |
| Scripts | `scripts/*.ts` | Setup, seed, ingest, seller, verify, buy, smoke, doctor, facilitator. |

## 4. Data model

### Dataset

```ts
type DatasetRecord = {
  id: string;
  slug: string;
  name: string;
  symbol: string;
  schema: string;
  source: string;
  feedUrl: string;
  payee: string;      // Hedera account receiving x402 payments
  publisher: string;  // Hedera account allowed to post
  curve: Curve;
  demand: DemandParams;
  maxAge: number;
  active: boolean;
  createdAt: string;
};
```

### Snapshot

```ts
type SnapshotRecord = {
  id: string;
  datasetId: string;
  seller: string;       // frozen payee
  payloadURI: string;   // internal handle, never exposed unpaid
  payloadHash: string;  // keccak256(canonical bytes)
  metaBlock: string;
  observedAt: number;   // source timestamp; age is measured from here
  registeredAt: number;
  limit: number;        // maxAge frozen at post time
  curve: Curve;         // frozen pricing basis
  demand: DemandParams;
  status: "FRESH" | "STALE";
};
```

The payload itself is stored at `.halflife/snapshots/<id>.json`. The snapshot record is the
order-book entry; the payload is private until the paid handler returns.

### Ledger entry

```ts
type LedgerEntry = {
  id: string;
  snapshotId: string;
  datasetId: string;
  payer: string;
  age: number;
  price: string;       // atomic units
  asset: string;
  network: string;
  transactionId: string;
  quoteAt: number;
  createdAt: string;
  payloadHash: string;
};
```

The ledger is keyed by `transactionId`; duplicate settlement notifications do not create
duplicate rows.

## 5. Price path

The runtime price is a pure function:

```text
age      = max(0, at - observedAt)
decay    = linear or smooth-halving(age)
mult     = demandMultiplier(demand)
price    = decay * mult / 1e18
```

Properties:

- **Monotonic in age** for a fixed curve.
- **Clamped at `floor`**, never negative.
- **Integer-only**, so the x402 amount is exact.
- **Frozen basis**: the snapshot stores its own curve and demand parameters, so a later dataset
  edit cannot reprice an already-posted snapshot.
- **Demand is opt-in**: the demo uses `maxMult = 1e18`, making the multiplier exactly `1e18`.

`validateParams` mirrors the old Solidity registry bounds:

- `halfLife > 0`
- `floor <= p0`
- `p0 <= 2^128`
- `maxMult >= 1e18` and `maxMult <= 2^64`
- `k <= 1e24`
- linear mode requires `aMax > 0`

## 6. Quote freezing

### The invariant

For a paid request, the amount in the `402` challenge must equal the amount in the signed
payment payload. Since Halflife's price changes with time, the amount must be a function of a
fixed timestamp, not of `Date.now()` at verification time.

### The mechanism

`GET /api/quote/:id` returns `payUrl = /api/data/:id?at=<quoteAt>`. The paid endpoint reads
`at` and computes the price from it. The x402 resource server's dynamic `price` callback calls
`quoteSnapshot(id, at, config, "pay")`, so both the challenge and the retry use the same amount.

### Rules

| Rule | Behavior |
|---|---|
| `at` in the future | rejected beyond `HALFLIFE_QUOTE_FUTURE_SKEW_SECONDS` (default 5s) |
| `at` before `observedAt` | clamped up to `observedAt` |
| `at` older than TTL | rejected with `QUOTE_EXPIRED` (default 300s) |
| `at` omitted on a paid URL | stable 5-minute bucket, so a retry still matches |
| snapshot stale at `at` | `410 STALE` before any challenge |

Clamping matters for fairness: a buyer cannot request a timestamp before the snapshot existed
and pay a "younger" price. Expiry matters for replay: an old quote cannot be reused forever.

## 7. x402 exact on Hedera

### Sequence

```text
Buyer                     Halflife server                  Facilitator              Hedera
  |                              |                              |                     |
  |-- GET /api/quote/42 -------->|                              |                     |
  |<-- price, payUrl, payTo -----|                              |                     |
  |                              |                              |                     |
  |-- GET /api/data/42?at=... -->|                              |                     |
  |<-- 402 + PAYMENT-REQUIRED ---|                              |                     |
  |                              |                              |                     |
  |  build partially signed      |                              |                     |
  |  TransferTransaction         |                              |                     |
  |                              |                              |                     |
  |-- GET + PAYMENT-SIGNATURE -->|                              |                     |
  |                              |-- verify + settle ---------->|                     |
  |                              |                              |-- co-sign/submit -->|
  |                              |                              |<-- SUCCESS ---------|
  |                              |<-- settlement receipt -------|                     |
  |                              |  run handler                 |                     |
  |                              |  write ledger (onAfterSettle)|                     |
  |<-- payload + PAYMENT-RESPONSE|                              |                     |
```

### Why there is no EIP-3009

EIP-3009 is an EVM token authorization standard. Hedera's `exact` scheme uses a Hedera
`TransferTransaction` instead:

1. The buyer sets the transaction's account ID to the facilitator's fee payer.
2. The buyer partially signs the transfer.
3. The payload is base64-encoded into `PAYMENT-SIGNATURE`.
4. The facilitator verifies the payer's signature, co-signs as fee payer, and submits.
5. The facilitator waits for a `SUCCESS` receipt and returns the transaction ID.

The facilitator never takes custody of the payment amount. It pays the network fee, and the
transfer moves the asset from buyer to seller.

### Headers

| Header | Encoding | Contains |
|---|---|---|
| `PAYMENT-REQUIRED` | base64 JSON | `x402Version`, resource, `accepts[]` |
| `PAYMENT-SIGNATURE` | base64 JSON | signed payment payload |
| `PAYMENT-RESPONSE` | base64 JSON | `success`, transaction id, payer, network, amount, asset |

The `accepts[]` entry in the demo looks like:

```json
{
  "scheme": "exact",
  "network": "hedera:testnet",
  "amount": "1972750",
  "asset": "0.0.<asset>",
  "payTo": "0.0.<seller>",
  "maxTimeoutSeconds": 180,
  "extra": { "feePayer": "0.0.<facilitator-fee-payer>" }
}
```

## 8. Protected request lifecycle

`GET /api/data/:id` does two things before delegating to x402:

1. Parse `snapshotId` and `at`.
2. Call `quoteSnapshot(..., "pay")` to validate freshness and the quote window.

That pre-validation ensures a stale snapshot returns a clean `410` with **no payment
challenge**. If the quote is valid, the request goes through `withX402`:

1. The resource server builds the challenge from `dataRouteConfig`.
2. `price` resolves the frozen amount; `payTo` resolves the snapshot seller.
3. The facilitator verifies and settles the payment.
4. The handler runs, reads the private payload, and returns it with `x-halflife-*` headers.
5. `onAfterSettle` writes the ledger row using those headers and the settlement result.

`withX402` settles only when the handler returns a status below `400`. A missing payload or a
handler error does not charge the buyer.

## 9. Feeds and provenance

Every payload is canonical JSON: object keys sorted recursively, no whitespace, bigints as
strings. The committed hash is `keccak256(utf8(canonicalJson))`.

| Source | `observedAt` | `metaBlock` | Re-verifiable |
|---|---|---|---|
| Chainlink ETH/USD | round `updatedAt` | Arbitrum block number | Yes, re-read round at block |
| Arbitrum gas | block timestamp | Arbitrum block number | Yes, re-read precompile at block |
| Polymarket | now | `1` | No, attested |
| CoinGecko | `last_updated_at` | `1` | No, attested |
| Yahoo | `regularMarketTime` | `1` | No, attested |
| Generic HTTP | now | `1` | No, attested |

`verifySnapshot` checks the stored payload hash first. For Chainlink and Arbitrum gas it rebuilds
the payload from the source and compares hashes. For attested sources it returns
`UNVERIFIABLE` while confirming the local payload matches the committed hash.

## 10. Storage and concurrency

```text
.halflife/
  store.json              datasets, snapshots, demand, ledger, counters
  snapshots/<id>.json     canonical payload bytes
```

- Writes go through an in-process promise queue (`withLock`).
- `store.json` is written to a temporary file and atomically renamed.
- Bigints are serialized as strings in JSON.
- Payloads are written before the snapshot record is persisted.

Limits:

- One process only. Two Next.js instances would have two independent locks.
- No transaction across store and payload write; a crash between them leaves a snapshot record
  without a payload, which is handled as `PAYLOAD_GONE`.
- No backup or compaction. The demo is small and disposable.

For production, replace the store with a transactional database and object storage with
immutable writes.

## 11. Failure modes

| Failure | Behavior |
|---|---|
| Facilitator unreachable | `/supported` fails; quote still works with `feePayer: null`; payment cannot settle. |
| Buyer lacks asset | Facilitator rejects; no ledger row; buyer sees payment failure. |
| Seller not associated with token | Settlement fails with `TOKEN_NOT_ASSOCIATED_TO_ACCOUNT`; `doctor` checks it. |
| Quote expired | `400 QUOTE_EXPIRED`; buyer requests a new quote. |
| Quote in future | `400 QUOTE_IN_FUTURE`. |
| Snapshot stale | `410 STALE`; no challenge, no charge. |
| Dataset inactive | `410 DATASET_INACTIVE`. |
| Payload missing | `410 PAYLOAD_GONE`; no settlement. |
| Ledger write fails after settlement | Purchase still succeeded; the server logs the error. `/api/buy` has a fallback write. |
| Duplicate settlement notification | Ledger keyed by transaction ID; no duplicate row. |
| Seller is the buyer | Allowed by the demo guard for seller-owned datasets; this is a demo convenience, not a market rule. |

## 12. Deployment modes

### Testnet (current)

- `HALFLIFE_NETWORK=hedera:testnet`
- `HALFLIFE_FACILITATOR_URL=https://x402.org/facilitator`
- Public facilitator advertises `exact` and a fee payer.
- `npm run setup` creates buyer, seller, and HTS token.
- `npm run dev` or `npm run build && npm start`.

### Self-hosted facilitator

- Run `npm run facilitator` with a funded `HEDERA_FACILITATOR_ACCOUNT_ID` and key.
- Set `HALFLIFE_FACILITATOR_URL=http://127.0.0.1:4021`.
- Useful for mainnet or for owning the fee payer.
- The facilitator is still a trust boundary.

### Mainnet (not shipped)

- Real USDC or an HTS asset with real value.
- A facilitator you trust, or self-hosted.
- Durable storage, multiple instances, rate limits, monitoring.
- A real answer to freshness attestation before claiming trustlessness.

## 13. Invariants to preserve

1. **Amount stability:** a paid URL's amount depends only on `snapshot`, `at`, and the frozen
   basis. No wall-clock input in the price.
2. **Payee stability:** `payTo` comes from the snapshot, never from the request.
3. **Payload privacy:** no unpaid route returns payload bytes.
4. **No charge on failed delivery:** settlement only after a `<400` handler response.
5. **Freshness gate:** stale snapshots are rejected before a challenge.
6. **Ledger idempotence:** one row per transaction ID.
7. **Frozen basis:** later dataset changes cannot reprice old snapshots.

## 14. Extension points

- Replace the JSON store with Postgres or SQLite plus object storage.
- Add a publisher signature over `(payloadHash, observedAt, metaBlock)` for stronger attestation.
- Add an optimistic challenge window with a bond and slashing.
- Mirror the registry to an HCS topic for discovery.
- Add a split payment or protocol fee; the exact scheme does not express a split, so this needs
  a different settlement design.
- Add collections/vintage pricing; that is a new market layer, not a tweak to this curve.
