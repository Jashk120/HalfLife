# Trust and security model

Halflife is a demo with real testnet payments. This document states exactly what the code
enforces, what it trusts, and what a reader must not claim.

## 1. What Halflife protects

- **Payment amount:** the buyer pays the amount frozen in the quote.
- **Payee:** the payment goes to the seller frozen into the snapshot.
- **Payload confidentiality:** the payload is not returned before payment settles.
- **Freshness gate:** a stale snapshot cannot be bought.
- **Ledger integrity:** one ledger row per Hedera transaction ID.
- **Spend limits:** the server-side buyer has a dataset allowlist, per-buy cap, and hourly
  budget.

These are application-level properties. They are not a claim of trustless data provenance.

## 2. Threat model

### Actors

| Actor | Capability | Incentive |
|---|---|---|
| Buyer | pays for snapshots, chooses `at` | pay less, get fresher data |
| Seller / publisher | registers datasets, posts snapshots | be paid, possibly overstate freshness |
| Facilitator | verifies payment, co-signs, submits | earn fees, censor, leak metadata |
| Feed provider | supplies source data | be correct, or be wrong/manipulated |
| Operator | runs the app, holds buyer/seller keys | keep the demo working |
| Network observer | sees HTTP and Hedera traffic | correlate buyers and sellers |

### Assets

- buyer and seller private keys
- the settlement asset (testnet HLFUSD, USDC, or HBAR)
- the private payload store
- the ledger and its transaction IDs
- the integrity of the freshness claim

## 3. Enforced invariants

### Amount integrity

`quoteSnapshot(id, at, "pay")` is deterministic for `(snapshot, at)`. The x402 resource server
uses the same function for the challenge. The signed amount must equal the challenge amount.
A mismatch fails verification.

### Payee integrity

`dataRouteConfig.payTo` calls `getSnapshot(id).seller`. The request cannot supply a payee. A
dataset's payee can change later, but an existing snapshot keeps the seller frozen at post time.

### Quote bounds

- `at` cannot be in the future beyond the configured skew.
- `at` is clamped up to `observedAt`.
- `at` expires after the quote TTL.
- An omitted `at` on a paid URL uses a stable 5-minute bucket, not the live clock.

Could a buyer manipulate `at` to pay less? A future `at` is rejected. A past `at` makes the
snapshot look **younger**, which is more expensive, never cheaper. A timestamp before
`observedAt` is clamped. The only cheaper direction is waiting, and waiting is the product.

### Delivery atomicity

`withX402` verifies payment, runs the handler, and settles only when the handler returns a
status below `400`. The handler reads the private payload and sets the ledger headers. If the
payload is missing or stale, the handler fails and settlement does not occur.

### Ledger idempotence

`recordPurchase` checks for an existing row with the same `transactionId`. A duplicate
settlement notification returns the existing row.

## 4. Trust boundaries

### 4.1 Freshness is poster-attested

This is the most important limitation. The publisher supplies `observedAt` and `metaBlock`.
The server validates that `observedAt` is not in the future, but it does not prove when the
source observation happened.

A dishonest publisher could:

- post stale data with a fresh `observedAt`
- post a real payload with a false source block
- post a payload that does not match the claimed feed

Mitigations in the demo:

- Chainlink ETH/USD and Arbitrum gas are **re-verifiable** by re-reading the source at the
  claimed block.
- Polymarket, CoinGecko, Yahoo, and generic HTTP are labeled `UNVERIFIABLE`.
- The payload hash is committed and checked locally.

This is not enough for trustless age. Upgrade paths, weakest to strongest:

1. Same-chain blockhash verification binding a block to its timestamp.
2. A signed reporter attestation by a bonded party.
3. An optimistic challenge window with slashing.

**Do not claim trustless freshness until (1) or (3) ships.**

### 4.2 The facilitator

The facilitator:

- verifies the buyer's signature
- co-signs as the fee payer
- submits the transfer
- returns the transaction ID

It does not take custody of the payment amount: the transfer moves the asset from buyer to
seller. But it does see the signed payment and can censor or delay settlement. On testnet the
demo uses `x402.org`; on mainnet use a facilitator you trust or self-host one.

### 4.3 Feed providers

Chainlink and Arbitrum RPC are external dependencies. A compromised RPC can return a false
round or block. Verification reduces, but does not eliminate, this risk.

Polymarket and CoinGecko are HTTP APIs. The server trusts their response at fetch time. The
payload is attested, not proven.

### 4.4 The operator

The operator holds the buyer and seller keys in `.env.local`. The operator can:

- read every stored payload
- post snapshots
- buy snapshots
- change the seller or dataset configuration
- delete the store

This is a demo, not a multi-tenant custody system. Do not put real value behind keys you would
not trust the operator with.

### 4.5 The local store

The JSON store is protected by an in-process mutex and atomic rename. It is not protected
against:

- multiple app processes writing the same directory
- a crash between the payload write and the snapshot write
- disk loss
- an operator editing the file

For production, use a transactional database and durable object storage.

## 5. Known attacks and limitations

### Fake freshness

A seller can overstate freshness. This is the core unsolved problem. `verify` only catches
sources that can be re-derived. It does not prove the seller read the source at the claimed
time.

### Wash demand

If the demand multiplier is enabled, a seller can buy their own snapshots to raise demand and
therefore the price. The demo keeps `maxMult = 1e18` (off). Do not enable demand without a cost
or identity mechanism.

### Self-dealing

The demo's buyer guard allows a seller-owned dataset even if it is not in the allowlist. That
is a convenience for the seller panel. It is not a market integrity rule.

### Quote replay

An old `at` is rejected after the TTL. An old quote cannot be replayed forever. The same
`at` can be reused inside the TTL; the facilitator should reject a duplicate transaction ID.
The ledger also deduplicates.

### Free quote spam

Quotes are free and unauthenticated. An attacker can generate load without paying. Rate-limit
the quote route before exposing it publicly.

### Payload copying

A buyer can republish a payload after purchase. The protocol does not enforce exclusivity or
DRM. The seller's recourse is the price of freshness, not a license.

### Facilitator censorship

A facilitator can refuse to settle a valid payment. The buyer can retry with another
facilitator, but the demo is configured with one. Multi-facilitator failover is future work.

### Key compromise

A leaked buyer key lets an attacker spend the buyer's token balance. A leaked seller key lets
an attacker post snapshots and redirect payee changes for future snapshots. A leaked operator
key can create accounts and tokens. Rotate keys and use a secret manager outside the demo.

### Token association and decimals

A recipient without a token association fails settlement. A misconfigured `decimals` value
would make display amounts wrong and could make the signed amount wrong. `doctor` checks
association; the asset config is validated by the app.

### Clock skew

The quote allows a small future skew. A buyer with a badly skewed clock can produce a quote
that expires immediately or is rejected. The demo assumes reasonably synchronized clocks.

## 6. What `verify` actually proves

`npm run verify -- <snapshotId>`:

1. Reads the stored canonical payload.
2. Recomputes its keccak256 hash and compares it to the committed hash.
3. For Chainlink: re-reads the round and rebuilds the payload at the claimed source block.
4. For Arbitrum gas: re-reads the precompile at the claimed block and rebuilds the payload.
5. For everything else: returns `UNVERIFIABLE`.

It proves the local bytes match the committed hash, and for two sources it proves the payload
is reproducible from the chain. It does not prove the publisher fetched it at the claimed wall
clock time, and it does not prove the source itself is honest.

## 7. Mainnet readiness checklist

- [ ] Freshness attestation beyond poster assertion, or an explicit "trusted publisher" model.
- [ ] A facilitator you operate or a contracted provider with an SLA.
- [ ] Durable, transactional storage; no single-process JSON.
- [ ] Rate limits, authentication, and abuse monitoring on quote and seller routes.
- [ ] Secret management and key rotation.
- [ ] Real USDC or a vetted HTS asset with correct decimals.
- [ ] Monitoring for settlement failures, stale feeds, and fee-payer balance.
- [ ] A clear legal/data-licensing posture for every feed.
- [ ] An incident response plan for a compromised seller or facilitator.
- [ ] A decision on whether demand is enabled, and a wash-trade mitigation if so.

## 8. Reporting

This is a demo repository. If you find a vulnerability, open an issue with reproduction steps
and avoid using it against a deployment you do not own. Do not test with funds you cannot
afford to lose.
