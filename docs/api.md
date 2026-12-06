# API and MCP reference

The Halflife app exposes a small HTTP API and an MCP server. Both read the same market state.

- HTTP base URL: `HALFLIFE_PUBLIC_BASE_URL` (default `http://localhost:3000`)
- MCP HTTP URL: `http://127.0.0.1:4100/mcp`
- MCP server card: `http://127.0.0.1:4100/.well-known/mcp.json`

All JSON responses are `cache-control: no-store`.

## 1. Conventions

### Error shape

Errors from the app routes use:

```json
{
  "ok": false,
  "error": "snapshot 42 is STALE and cannot be bought",
  "code": "STALE",
  "details": {
    "snapshotId": "42",
    "age": 4200,
    "limit": 3600,
    "observedAt": 1792925000
  }
}
```

`code` and `details` are optional. An unexpected error returns HTTP `500` with `ok: false` and
an `error` string.

### Identifiers

- Dataset IDs and snapshot IDs are decimal strings (`"1"`, `"42"`).
- Hedera account IDs are `0.0.x`.
- HTS asset IDs are `0.0.x`; HBAR is `0.0.0`.
- Network IDs are CAIP-2: `hedera:testnet` or `hedera:mainnet`.

### Amounts

Prices are atomic units of the settlement asset, as decimal strings. For a 6-decimal token,
`1972750` means `1.972750`. Display fields (for example `priceUsd`) are formatted for humans
but are not authoritative for payment.

## 2. Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/api/market` | none | datasets, snapshots, live prices, accounts, facilitator |
| `GET` | `/api/quote/:snapshotId` | none | free quote, optionally frozen with `?at=` |
| `GET` | `/api/data/:snapshotId` | x402 | protected payload delivery |
| `POST` | `/api/buy` | server buyer key | quote, guard, pay, and return payload |
| `GET` | `/api/books` | none | ledger of settled purchases |
| `GET` | `/api/seller` | none | seller datasets and latest snapshots |
| `POST` | `/api/seller/register` | optional bearer | register a dataset |
| `POST` | `/api/seller/post` | optional bearer | fetch and post one snapshot |
| `POST` | `/api/agent` | OpenCode Go | LLM chooses and buys a snapshot |
| `GET` | `/api/health` | none | facilitator, fee payer, balances, association, counts |

## 3. Market

```http
GET /api/market
```

Returns the live market. The response includes:

- network, chain name, facilitator URL, fee payer, explorer base, mirror node
- settlement asset `{ id, symbol, decimals }`
- quote TTL and whether demand is enabled
- buyer and seller balances (if configured)
- datasets with their curve, demand parameters, snapshots, best fresh price, fresh count

Each snapshot includes its frozen `curve` and `demandParams`, so a UI can draw the exact curve
that was committed at post time.

Example (abbreviated):

```json
{
  "network": "hedera:testnet",
  "chainName": "Hedera Testnet",
  "facilitatorUrl": "https://x402.org/facilitator",
  "feePayer": "0.0.<fee-payer>",
  "asset": { "id": "0.0.<asset>", "symbol": "HLFUSD", "decimals": 6 },
  "quoteTtlSeconds": 300,
  "demandEnabled": false,
  "datasets": [
    {
      "id": "1",
      "slug": "eth-usd-spot",
      "name": "ETH/USD Spot",
      "curve": { "p0": "2.0000", "floor": "0.2000", "aMax": 86400, "halfLife": 3600, "halving": false },
      "snapshots": [
        {
          "id": "7",
          "age": 120,
          "price": "1.9750",
          "priceAtomic": "1975000",
          "fresh": true,
          "limit": 3600,
          "observedAt": 1792929200,
          "payloadHash": "0x..."
        }
      ],
      "bestPrice": "1.9750",
      "freshCount": 1
    }
  ]
}
```

## 4. Quote

```http
GET /api/quote/:snapshotId?at=<unix-seconds>
```

`at` is optional. Without it, the quote uses the current time. With it, the price is frozen at
that timestamp, subject to the rules below.

Response:

```json
{
  "ok": true,
  "snapshotId": "7",
  "datasetId": "1",
  "feed": "eth-usd-spot",
  "name": "ETH/USD Spot",
  "ageSeconds": 120,
  "quoteAt": 1792929320,
  "expiresAt": 1792929620,
  "priceAtomic": "1975000",
  "priceUsd": "1.9750",
  "asset": { "id": "0.0.<asset>", "symbol": "HLFUSD", "decimals": 6 },
  "network": "hedera:testnet",
  "payTo": "0.0.<seller>",
  "facilitator": "https://x402.org/facilitator",
  "feePayer": "0.0.<fee-payer>",
  "payUrl": "http://localhost:3000/api/data/7?at=1792929320",
  "fresh": true,
  "maxAge": 3600,
  "observedAt": 1792929200,
  "payloadHash": "0x...",
  "quoteId": "a1b2c3d4e5f6a7b8"
}
```

Quote rules:

| Condition | Result |
|---|---|
| `at` is not a positive integer | `400 BAD_QUOTE_TIME` |
| `at` is more than the future skew ahead | `400 QUOTE_IN_FUTURE` |
| `at` predates the snapshot | clamped to `observedAt` |
| `at` is older than the quote TTL | `400 QUOTE_EXPIRED` |
| snapshot is stale at `at` | `410 STALE` |
| dataset is inactive | `410 DATASET_INACTIVE` |
| snapshot is missing | `404 SNAPSHOT_NOT_FOUND` |

The `?at=` value in `payUrl` is the one that must be used for payment. Do not recompute it.

## 5. Protected data

```http
GET /api/data/:snapshotId?at=<unix-seconds>
```

This is the x402 resource. A plain request receives:

```http
HTTP/1.1 402 Payment Required
PAYMENT-REQUIRED: <base64 JSON>
cache-control: no-store
```

Decoded `PAYMENT-REQUIRED` (abbreviated):

```json
{
  "x402Version": 2,
  "resource": {
    "url": "http://localhost:3000/api/data/7?at=1792929320",
    "description": "Halflife staleness-priced data snapshot (x402 exact, Hedera)",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "hedera:testnet",
      "amount": "1975000",
      "asset": "0.0.<asset>",
      "payTo": "0.0.<seller>",
      "maxTimeoutSeconds": 180,
      "extra": { "feePayer": "0.0.<fee-payer>" }
    }
  ]
}
```

An x402 client pays and retries with `PAYMENT-SIGNATURE`. On success:

```http
HTTP/1.1 200 OK
PAYMENT-RESPONSE: <base64 JSON receipt>
x-halflife-snapshot: 7
x-halflife-dataset: 1
x-halflife-age: 120
x-halflife-quote-at: 1792929320
x-halflife-payload-hash: 0x...
x-halflife-price: 1975000
cache-control: no-store
```

Body:

```json
{
  "ok": true,
  "snapshot": {
    "id": "7",
    "datasetId": "1",
    "seller": "0.0.<seller>",
    "observedAt": 1792929200,
    "age": 120,
    "limit": 3600,
    "payloadHash": "0x...",
    "metaBlock": "123456789"
  },
  "quote": {
    "priceAtomic": "1975000",
    "priceUsd": "1.9750",
    "asset": { "id": "0.0.<asset>", "symbol": "HLFUSD", "decimals": 6 },
    "network": "hedera:testnet",
    "payTo": "0.0.<seller>",
    "quoteAt": 1792929320,
    "quoteId": "a1b2c3d4e5f6a7b8"
  },
  "payload": { "source": "chainlink", "feed": "eth-usd-spot", "...": "..." }
}
```

Important behavior:

- The handler validates freshness **before** x402. A stale snapshot returns `410` with no
  payment challenge.
- Payment settles only after the handler returns a status below `400`.
- A non-payer never receives the payload.

## 6. Server-side buy

```http
POST /api/buy
content-type: application/json
```

Body:

```json
{
  "snapshotId": "7",
  "maxPriceUsd": "2.00"
}
```

`maxPrice` is accepted as an alias for `maxPriceUsd`. The cap is optional. If the current quote
exceeds it, the route returns `409 PRICE_TOO_HIGH` before paying.

Success response (abbreviated):

```json
{
  "ok": true,
  "snapshotId": "7",
  "datasetId": "1",
  "feed": "eth-usd-spot",
  "age": "120",
  "quoted": "1.9750",
  "paid": "1.9750",
  "asset": "HLFUSD",
  "network": "hedera:testnet",
  "payTo": "0.0.<seller>",
  "payer": "0.0.<buyer>",
  "transactionId": "0.0.<fee-payer>@1792929324.123456789",
  "hashscanUrl": "https://hashscan.io/testnet/transaction/...",
  "mirrorNodeUrl": "https://testnet.mirrornode.hedera.com/api/v1/transactions/...",
  "payloadHash": "0x...",
  "payload": { "source": "chainlink", "...": "..." },
  "quoteAt": 1792929320,
  "challenge": [{ "scheme": "exact", "network": "hedera:testnet", "...": "..." }],
  "steps": [
    { "step": "quote", "ok": true, "detail": "1.9750 HLFUSD at age 120s" },
    { "step": "402 challenge", "ok": true, "detail": "exact hedera:testnet 1975000 atomic -> 0.0.<seller>" },
    { "step": "hedera settlement", "ok": true, "detail": "0.0.<fee-payer>@... . payer 0.0.<buyer>" },
    { "step": "delivered", "ok": true, "detail": "payload 0x..." }
  ]
}
```

This route is a convenience for the dashboard and agent. It uses the server's buyer key. A real
agent can instead pay `/api/data/:id` directly; `npm run buy` demonstrates that path.

Failure codes include:

| Code | Status | Meaning |
|---|---|---|
| `PRICE_TOO_HIGH` | 409 | quote exceeds the caller's `maxPrice` |
| `DATASET_NOT_ALLOWED` | 403 | dataset is not allowlisted and not seller-owned |
| `MAX_BUY_EXCEEDED` | 403 | quote exceeds the per-buy cap |
| `HOURLY_BUDGET_EXCEEDED` | 429 | hourly demo budget exhausted |
| `PAYMENT_FAILED` | 402/502 | x402 payment or settlement failed |
| `STALE` | 410 | snapshot cannot be bought |

## 7. Books

```http
GET /api/books?limit=25&snapshotId=7&buyer=0.0.x&datasetId=1
```

All filters are optional. `limit` is clamped to 1..200 (default 25).

```json
{
  "count": 1,
  "purchases": [
    {
      "id": "12",
      "snapshotId": "7",
      "datasetId": "1",
      "buyer": "0.0.<buyer>",
      "age": 120,
      "price": "1.9750",
      "priceAtomic": "1975000",
      "asset": "HLFUSD",
      "network": "hedera:testnet",
      "transactionId": "0.0.<fee-payer>@1792929324.123456789",
      "hashscanUrl": "https://hashscan.io/testnet/transaction/...",
      "mirrorNodeUrl": "https://testnet.mirrornode.hedera.com/api/v1/transactions/...",
      "quoteAt": 1792929320,
      "paidAt": "2026-10-25T12:00:00.000Z",
      "payloadHash": "0x..."
    }
  ]
}
```

## 8. Seller

### List seller datasets

```http
GET /api/seller
```

Returns the configured seller's datasets, their curve, latest snapshot, and fresh count.

### Register a dataset

```http
POST /api/seller/register
authorization: Bearer <HALFLIFE_SELLER_ADMIN_TOKEN>
content-type: application/json
```

Body:

```json
{
  "name": "BTC/USD Spot",
  "symbol": "BTCUSD",
  "feedUrl": "https://query1.finance.yahoo.com/v8/finance/chart/BTC-USD",
  "p0": "2.00",
  "floor": "0.10",
  "aMax": 3600,
  "halfLife": 300,
  "halving": true,
  "maxAge": 900
}
```

`name`, `symbol`, and `feedUrl` are required. The route infers `source: "yahoo"` for a Yahoo
chart URL; otherwise it defaults to `"http"`. `p0` and `floor` are display units; `aMax`,
`halfLife`, and `maxAge` are seconds.

If `HALFLIFE_SELLER_ADMIN_TOKEN` is unset, the route allows local demo use. Set the token before
exposing the app publicly.

### Post a snapshot

```http
POST /api/seller/post
authorization: Bearer <HALFLIFE_SELLER_ADMIN_TOKEN>
content-type: application/json

{ "datasetId": "6", "force": false }
```

The server fetches the dataset's feed, canonicalizes the payload, hashes it, and posts a
snapshot. If the payload hash is unchanged from the latest snapshot and `force` is false, the
post is skipped with `posted: false`.

## 9. Agent

```http
POST /api/agent
content-type: application/json

{ "question": "Buy the freshest data at a fair price." }
```

The route calls the OpenCode Go OpenAI-compatible API directly at
`OPENCODE_GO_BASE_URL` (default `https://opencode.ai/inference/go/openai/v1`) using
`OPENCODE_API_KEY` and `OPENCODE_MODEL`. It sends a stable `x-opencode-session` header and a
`halflife-sentinel/1.0` user agent. No local OpenCode server or CLI is required, so the route
runs on Vercel. It builds a market summary, asks the model for a JSON plan, validates
`maxPrice`, and executes a purchase through the same server-side buyer.

An optional `sessionId` in the request body is forwarded as `x-opencode-session`; otherwise
the route generates one per request.

A successful execution returns `{ ok: true, executed: true, plan, receipt }`. If the model
chooses `wait` or `refuse`, it returns `executed: false` with the plan. A missing key returns
`503`; provider failures return `502`; an unusable plan returns `422 BAD_PLAN`.

### Cron ingest

```http
GET|POST /api/cron/ingest
authorization: Bearer <CRON_SECRET>
```

Ingests datasets 1–4 and returns per-dataset results. If `CRON_SECRET` is set, the caller must
send it as a bearer token. Used by `.github/workflows/ingest.yml` or Vercel Cron.

## 10. Health

```http
GET /api/health
```

```json
{
  "ok": true,
  "network": "hedera:testnet",
  "asset": { "id": "0.0.<asset>", "symbol": "HLFUSD", "decimals": 6 },
  "facilitator": {
    "url": "https://x402.org/facilitator",
    "hedera": true,
    "feePayer": "0.0.<fee-payer>",
    "error": null
  },
  "buyer": { "accountId": "0.0.<buyer>", "hbar": "25.0000", "asset": "9983.7816", "associated": true },
  "seller": { "accountId": "0.0.<seller>", "hbar": "25.0000", "asset": "16.2183", "associated": true },
  "counts": { "datasets": 5, "snapshots": 5, "purchases": 13 },
  "serverTime": 1792930426072
}
```

`ok` is true when the facilitator advertises `exact` for the configured network. Balances and
association are read from the Hedera mirror node.

## 11. MCP server

### Tools

| Tool | Input | What it does |
|---|---|---|
| `health` | none | facilitator, fee payer, accounts, balances, counts |
| `list_datasets` | none | datasets with fresh count and best fresh price |
| `get_dataset` | `datasetId` | full dataset detail |
| `get_curve` | `datasetId` | pricing basis plus 24 sampled `{age, price}` points |
| `quote` | `snapshotId`, optional `at` | free quote with frozen price and `payUrl` |
| `list_snapshots` | optional `datasetId`, `onlyFresh`, `limit` | snapshot list, fresh by default |
| `get_payment_challenge` | `snapshotId` | raw HTTP 402 `PAYMENT-REQUIRED` challenge |
| `buy` | `snapshotId`, optional `maxPrice` | **real** x402 purchase through `/api/buy` |
| `verify_purchase` | `snapshotId`, optional `buyer` | ledger lookup for a snapshot |
| `get_books` | optional `limit` | recent purchases with transaction IDs |

### Run

```bash
npm run mcp          # stdio
npm run mcp:http     # Streamable HTTP on 127.0.0.1:4100
npm run mcp:client -- list_datasets
npm run mcp:client -- quote '{"snapshotId":"7"}'
npm run mcp:smoke
MCP_SMOKE_BUY=1 npm run mcp:smoke
```

### Register with OpenCode

The repository ships a project-local `opencode.json` that registers the server as a local
stdio MCP server, so the agent sees the tools as the `halflife` namespace:

```json
{
  "mcp": {
    "servers": {
      "halflife": {
        "type": "local",
        "command": ["npx", "tsx", "mcp/src/server.ts"],
        "environment": { "HALFLIFE_BASE_URL": "http://localhost:3000" }
      }
    }
  }
}
```

`opencode mcp list` should report `halflife connected`. A verified call to `buy` purchased
HBAR/USD snapshot `#31` for **0.9380 HLFUSD** (payer `0.0.11165779`) and wrote ledger entry
`#35` with Hedera transaction `0.0.9185802@1796451647.091662027`; `verify_purchase` found the
receipt and the delivered payload hash matched.

The app's `/api/buy` route enforces the demo hourly budget. If earlier agent cycles have
exhausted it, start the app with a larger budget for the MCP test, for example
`HALFLIFE_HOURLY_BUDGET_USD=200 npm run dev`; `.env.local` can keep the conservative default.

The HTTP server exposes:

- `GET /health`
- `GET /.well-known/mcp.json` (server card and tool catalog)
- `POST /mcp` (Streamable HTTP)

CORS defaults to localhost/loopback. Set `MCP_ALLOWED_ORIGINS` to a comma-separated allowlist
before exposing it.

### Environment

| Variable | Default | Purpose |
|---|---|---|
| `HALFLIFE_BASE_URL` / `HALFLIFE_PUBLIC_BASE_URL` | `http://localhost:3000` | app the MCP server calls |
| `HALFLIFE_NETWORK` | `hedera:testnet` | network label |
| `MCP_TRANSPORT` | `stdio` | `stdio` or `http` |
| `MCP_HTTP_HOST` / `MCP_HTTP_PORT` | `127.0.0.1` / `4100` | HTTP bind |
| `MCP_ALLOWED_ORIGINS` | localhost only | CORS allowlist |
| `MCP_URL` | `http://127.0.0.1:4100/mcp` | client CLI / smoke URL |

## 12. Error codes

| Code | Typical status | Meaning |
|---|---|---|
| `BAD_QUOTE_TIME` | 400 | `at` is not a positive integer |
| `QUOTE_IN_FUTURE` | 400 | `at` is beyond the allowed skew |
| `QUOTE_EXPIRED` | 400 | quote older than TTL |
| `OBSERVED_IN_FUTURE` | 400 | poster supplied a future `observedAt` |
| `BAD_PAYLOAD` | 400 | payload is not a JSON object |
| `BAD_META_BLOCK` | 400 | `metaBlock` is zero or invalid |
| `BAD_MAX_AGE` | 400 | `maxAge` is not positive |
| `SNAPSHOT_NOT_FOUND` | 404 | snapshot id does not exist |
| `DATASET_NOT_FOUND` | 404 | dataset id does not exist |
| `DATASET_EXISTS` | 409 | slug already registered |
| `DATASET_INACTIVE` | 410 | dataset is inactive |
| `STALE` | 410 | snapshot is past its freshness limit |
| `PAYLOAD_GONE` | 410 | payload file is missing |
| `PAYMENT_FAILED` | 402/502 | x402 payment failed |
| `PRICE_TOO_HIGH` | 409 | quote exceeds caller cap |
| `DATASET_NOT_ALLOWED` | 403 | demo allowlist rejects dataset |
| `MAX_BUY_EXCEEDED` | 403 | per-buy cap exceeded |
| `HOURLY_BUDGET_EXCEEDED` | 429 | hourly demo budget exhausted |
| `NOT_PUBLISHER` | 403 | account is not the dataset publisher |
| `NO_SELLER` | 503 | seller account is not configured |
| `STORE_UNREADABLE` | 500 | store JSON cannot be read |
| `ZERO_PRICE` | 500 | computed price is zero |
| `BAD_PLAN` | 422 | agent returned an invalid plan |

## 13. curl recipes

```bash
# market
curl -s http://localhost:3000/api/market | jq

# quote
curl -s "http://localhost:3000/api/quote/7" | jq

# raw 402 challenge
curl -sD - "http://localhost:3000/api/data/7?at=$(date +%s)" -o /dev/null

# health
curl -s http://localhost:3000/api/health | jq

# books
curl -s "http://localhost:3000/api/books?limit=5" | jq

# register a dataset (local demo, no admin token)
curl -s -X POST http://localhost:3000/api/seller/register \
  -H 'content-type: application/json' \
  -d '{"name":"BTC/USD Spot","symbol":"BTCUSD","feedUrl":"https://query1.finance.yahoo.com/v8/finance/chart/BTC-USD","p0":"2.00","floor":"0.10","aMax":3600,"halfLife":300,"halving":true,"maxAge":900}' | jq

# post a snapshot
curl -s -X POST http://localhost:3000/api/seller/post \
  -H 'content-type: application/json' \
  -d '{"datasetId":"6"}' | jq
```

For a real payment from the command line, use `npm run buy -- <snapshotId>` or an x402 client.
A bare `curl` is expected to stop at `402`.
