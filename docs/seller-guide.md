# Seller guide

A Halflife seller registers a data feed, posts snapshots, and receives x402 payments directly
on Hedera. This guide covers the seller workflow and the choices that determine your pricing.

## 1. Who can sell

In the demo, the seller is the account configured in `.env.local` as:

```dotenv
HALFLIFE_SELLER_ACCOUNT_ID=0.0.<seller>
HALFLIFE_SELLER_PRIVATE_KEY=0x...
```

That account becomes the `payee` and `publisher` for datasets registered through the app. The
buyer can be a different account, or the same account for a self-deal test.

For a multi-seller deployment you would add per-seller authentication and bind each registration
to an authenticated Hedera account. That is not in v1.

## 2. What you need

- A Hedera account associated with the settlement token (or unlimited automatic associations).
- A feed URL that returns JSON.
- A price curve and a freshness limit.
- The app running with seller credentials.

## 3. Register a dataset from the dashboard

The seller panel has two actions:

1. **Register dataset** — name, symbol, feed URL, `p0`, `floor`, `aMax`, `halfLife`, halving
   mode, and `maxAge`.
2. **Post snapshot** — fetch the feed and publish a snapshot.

The panel shows the seller's datasets, their latest snapshot, fresh count, and payout account.

## 4. Register a dataset with the API

```http
POST /api/seller/register
content-type: application/json
authorization: Bearer <HALFLIFE_SELLER_ADMIN_TOKEN>
```

If `HALFLIFE_SELLER_ADMIN_TOKEN` is unset, the local demo allows the request. Set the token
before exposing the app.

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

Required: `name`, `symbol`, `feedUrl`.

Optional:

| Field | Default | Meaning |
|---|---|---|
| `schema` | `<slug>.v1` | payload schema label |
| `source` | inferred | `yahoo`, `http`, or a custom label |
| `p0` | `1.00` | fresh price, display units |
| `floor` | `0.05` | minimum price, display units |
| `aMax` | `86400` | linear decay horizon, seconds |
| `halfLife` | `3600` | halving period, seconds |
| `halving` | `false` | use smooth halving instead of linear |
| `maxAge` | `3600` | freshness limit, seconds |

The response includes the dataset id, slug, payee, publisher, curve, demand parameters, and
`maxAge`.

### Registration rules

- `floor <= p0`
- `maxAge > 0`
- curve bounds match the old Solidity registry (see `validateParams`)
- the slug must be unique
- the configured seller account is the payee and publisher

## 5. Choose a price curve

The curve is the product. Two shapes:

### Linear

```text
p0 at age 0, straight line to floor at aMax, then flat.
```

Use it when you want a predictable, legible decay that reaches the floor at a known time.

Example: `p0=2.00`, `floor=0.20`, `aMax=86400` (24h). At 12h the price is `1.10`.

### Smooth halving

```text
p0 halves every halfLife seconds, with linear interpolation inside each period.
```

Use it when the value of the data halves on a natural cycle, or when you want a curve that
never quite reaches zero. `floor` still clamps it.

Example: `p0=1.50`, `floor=0.05`, `halfLife=600`. After 10 minutes the curve is near `0.75`
before interpolation and floor clamping.

### How to pick

- **`p0`** is the price at age zero. Set it from the value of a fresh observation to your buyer.
- **`floor`** is the price you are willing to accept for old-but-valid data. It must be low
  enough that the snapshot is still worth buying, but high enough to cover your costs.
- **`aMax`** (linear) is when the data becomes "old". A 24-hour feed and a 30-second feed should
  not share the same horizon.
- **`halfLife`** (halving) is the recency half-life. A short half-life makes freshness scarce
  and old data cheap.
- **`maxAge`** is a hard cutoff. Past it, the snapshot is stale and cannot be bought, regardless
  of price.

Do not set `maxAge` shorter than the time it takes you to publish a replacement. Otherwise the
market will have gaps.

## 6. Feed formats

### Yahoo Finance chart

If `feedUrl` contains `finance.yahoo.com`, the source defaults to `yahoo`. The adapter reads
`chart.result[0].meta` and extracts:

- `regularMarketPrice`
- `regularMarketTime`
- `symbol`, `currency`, `fullExchangeName`
- `previousClose` or `chartPreviousClose`

`observedAt` is `regularMarketTime`.

### Generic JSON

Any other URL is fetched and stored under `payload.body`. `observedAt` is the fetch time. This
is attested-only: the verifier cannot re-derive it.

### Built-in sources

The seed datasets use Chainlink, Arbitrum gas, Polymarket, and CoinGecko. Those adapters live in
`lib/src/server/feeds.ts`. A seller-registered dataset can use them only by choosing a matching
`source` value; the UI currently registers Yahoo or generic HTTP.

## 7. Post a snapshot

From the seller panel, press **Post snapshot**.

Or:

```http
POST /api/seller/post
content-type: application/json
authorization: Bearer <HALFLIFE_SELLER_ADMIN_TOKEN>

{ "datasetId": "6", "force": false }
```

The server:

1. Fetches the feed.
2. Canonicalizes the payload (sorted keys, no whitespace).
3. Computes `keccak256`.
4. Rejects a future `observedAt`.
5. Posts a snapshot with the frozen curve, demand, `maxAge`, and seller.
6. Writes the payload to `.halflife/snapshots/<id>.json`.

If the payload hash is unchanged from the latest snapshot and `force` is false, the post is
skipped with `posted: false`. This distinguishes "nothing new happened" from "the fetch failed".

## 8. Run a seller loop

```bash
npm run seller
```

The loop posts every dataset on an interval:

```dotenv
SELLER_INTERVAL_MS=20000
SELLER_FORCE=0
```

A single-feed post:

```bash
npm run ingest -- 6
npm run ingest -- 6 --force
```

The loop is a demo. For production, use a scheduler with retries, dead-letter handling, and
monitoring.

## 9. Payouts

- The x402 `exact` transfer pays the snapshot's `seller` account directly.
- There is **no protocol fee** in v1.
- The facilitator pays the Hedera network fee.
- The seller must be associated with the settlement token.
- A seller can see proceeds in the mirror node or HashScan for the payee account.

The seller does not need to be online at purchase time. The snapshot is already posted, and the
payment is a direct token transfer.

## 10. Verify your own data

```bash
npm run verify -- <snapshotId>
```

- `VERIFIED` means the payload can be rebuilt from a source block (Chainlink or Arbitrum gas).
- `UNVERIFIABLE` means the source is attested-only. This is expected for Yahoo, generic HTTP,
  Polymarket, and CoinGecko.

If you sell an attested-only feed, say so. Do not imply the age is trustless.

## 11. Seller checklist

- [ ] Seller account is associated with the settlement token.
- [ ] Feed URL is stable and returns JSON.
- [ ] `p0` and `floor` are in display units (the API converts to atomic units).
- [ ] `maxAge` is longer than your publishing interval.
- [ ] The seller loop or scheduler is running.
- [ ] `npm run doctor` is clean.
- [ ] You have posted at least one snapshot and bought it once as a smoke test.
- [ ] You are not claiming trustless freshness for an attested-only feed.
- [ ] `HALFLIFE_SELLER_ADMIN_TOKEN` is set before exposing the app.

## 12. Common errors

| Error | Cause | Fix |
|---|---|---|
| `name, symbol, and feedUrl are required` | missing field | fill all three |
| `floor must not exceed p0` | invalid curve | lower `floor` or raise `p0` |
| `maxAge must be positive` | zero or negative | use a positive number of seconds |
| `DATASET_EXISTS` | slug collision | use a different name/symbol |
| `NOT_PUBLISHER` | account is not the dataset publisher | use the seller account |
| `feed HTTP 404` | wrong URL | test the URL with `curl` |
| `feed returned no chart.result[0].meta` | not a Yahoo chart response | use a Yahoo chart URL or generic JSON |
| `feed missing regularMarketPrice/regularMarketTime` | Yahoo shape changed | inspect the response |
| `410 STALE` on your own snapshot | `maxAge` too short | post a fresh snapshot |
| `OBSERVED_IN_FUTURE` | feed timestamp ahead of server clock | check the feed and clock |
