# Five-minute demo

A tight run-through for the hackathon video. Everything is local except the Hedera testnet writes.

## Before recording

```bash
npm install
npm run setup          # only on a fresh clone
npm run seed           # demo data
npm run ingest         # fresh snapshots for datasets 1,2,3,4,6
npm run dev            # http://localhost:3000
```

In a second terminal:

```bash
npm run agent:deploy   # once; writes .halflife/agent/contract.json
npm run agent:identity # once; creates topics + HCS-11 profile
npm run agent:status   # sanity check: balance, identity, markets, audit
```

If you want the LLM analyst, make sure `opencode` is installed and `AGENT_LLM_MODEL` points at a working model. Leave `AGENT_LLM_AGENT` empty to use the runtime's default agent; Sentinel ignores `OPENCODE_AGENT`. Otherwise record the `--no-llm` path; the decision engine is labelled `fallback` in the dashboard and audit.

## 0:00–0:40 — the data market

Open `http://localhost:3000`.

Say: **"Halflife is a data market where freshness has a price. Sentinel is its first autonomous buyer: it pays per snapshot over x402, then decides whether the news is worth trading."**

Point at the dataset rows and the decaying prices. Open one quote to show the 402 challenge is real.

## 0:40–1:30 — paid perception

In the first terminal:

```bash
npm run agent:cycle -- --no-llm
```

While it runs, narrate the stages:

1. `perceive` — the agent quotes and buys the ETH and Polymarket snapshots. The terminal prints the facilitator transaction ids and the HLFUSD price it paid.
2. `analyst` — the deterministic baseline fades the extreme. If you are using the LLM, show the proposed JSON and the thesis instead.
3. `guardrails` — every check is printed. A failing edge/confidence/freshness check stops the trade.
4. `risk officer` — the second agent approves, reduces or vetoes.
5. `HCS audit` — the full record goes to the audit topic.

The first cycle may create the mirrored market. If it blocks on an empty market (implied 50% vs a 1.7% crowd), that is the guardrail working. Seed a counterparty and rerun:

```bash
npm run agent -- seed 1 no 1
npm run agent:cycle -- --no-llm --market 1
```

This time the on-chain YES price is near zero, the analyst's P(YES) clears the edge, and the trade executes.

## 1:30–2:30 — the decision and the trade

Open `http://localhost:3000/sentinel`.

Show:

- the **latest decision**: question, on-chain odds, action, confidence, P(YES), stake, thesis, signals, risks;
- the **hard guardrail** list (all green) and the **risk officer** verdict;
- the **on-chain trade** with a HashScan link;
- the **HCS audit** sequence number and link.

Click the HashScan trade link. Say: **"This is a real HBAR stake in the HalflifeMarket contract, not a simulation."**

Click the audit link. Say: **"The decision, the paid-data provenance, the guardrails that ran, and the settlement transaction are all in consensus order."**

## 2:30–3:30 — guardrails in action

Prove they are not decorative:

```bash
npm run agent:cycle -- --stake 5
```

Show the `stake_cap` failure. Then:

```bash
touch .halflife/agent/STOP
npm run agent:cycle
rm .halflife/agent/STOP
```

Show the `kill_switch` failure. Then:

```bash
npm run agent:cycle -- --stake 2
```

Show that a 2 HBAR stake above the 1.5 HBAR threshold needs `--approve`; rerun with `--approve` to show the human-in-the-loop path. The risk officer still gets the final say.

## 3:30–4:15 — identity

Open the identity panel on `/sentinel`, or run:

```bash
npm run agent:identity
npm run agent -- verify
```

Show:

- the two HCS-14 UAIDs (trader + risk officer);
- the identity topic with the HCS-11 profile;
- the audit topic;
- `verify` recomputing the SHA-384/Base58 hash and checking every audit message against the schema.

Say: **"HCS-14 is a draft, so we implement the AID target and publish an HCS-11 profile. ERC-8004 is compatible with Hedera's EVM; the README documents the registry path instead of pretending a private registry is the standard one."**

## 4:15–5:00 — resolution (optional)

If time allows, show the full lifecycle:

```bash
npm run agent -- resolve 1 no
npm run agent -- claim 1
```

Show the resolution and claim on HashScan. Say: **"The agent created the market, traded it, resolved it as the creator, and the winner pulled the payout. The audit topic has the whole story."**

## Reset between takes

```bash
rm -rf .halflife/agent/state.json .halflife/agent/decisions.jsonl
```

Keep `identity.json` and `contract.json` so you do not re-create topics or redeploy. Use `--force` on `agent:deploy` only when you intentionally want a new contract.
