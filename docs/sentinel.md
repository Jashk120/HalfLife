# Halflife Sentinel — an autonomous DeFi agent on Hedera

Halflife Sentinel is an agent that **pays for its own market data over x402, decides what to do with an LLM, has a second risk-officer agent review the decision, executes a trade on an on-chain prediction market, and writes the whole decision trail to HCS.**

It is the agent-native consumer of the Halflife data market. The market answers "what is fresh data worth?"; Sentinel answers "what does an agent do with it when nobody is watching?"

```text
                      ┌─────────────────────────────────────────────┐
                      │ Halflife data market (Next.js)              │
                      │ Chainlink ETH/USD · Polymarket · HBAR/USD   │
                      │ price(age) = decaying curve                 │
                      └───────────────┬─────────────────────────────┘
                                      │ GET /api/data/:id (x402 exact)
                                      │ 402 → sign HTS transfer → 200 + payload
                                      ▼
┌──────────────┐   1. perceive   ┌──────────────────────────────────────┐
│ Hedera       │◀────────────────│ Sentinel agent (agent/)             │
│ testnet      │                 │                                      │
│              │   2. decide     │  analyst LLM  ──► proposed trade     │
│ HCS topics   │◀────────────────│       │                              │
│ HashScan     │                 │  hard guardrails (deterministic)     │
│              │   3. review     │       │                              │
│              │◀────────────────│  risk officer LLM ──► approve/veto   │
│              │                 │       │                              │
│              │   4. execute    │  HalflifeMarket.trade()              │
│              │◀────────────────│       │                              │
│              │   5. audit      │  HCS audit message + local JSONL     │
└──────────────┘                 └──────────────────────────────────────┘
```

## 1. Why this is an agent, not a script

A script follows rules. Sentinel makes a judgement:

- It **selects and buys** the data it needs, paying per snapshot with x402. If a feed is stale it refuses to pay.
- It **estimates a probability** for a live Polymarket question using the paid signals and general knowledge.
- It **compares that estimate to the on-chain price** and only trades when the edge clears a threshold.
- A **second agent** (risk officer) reads the analyst's thesis and the hard guardrail report, and can veto or reduce the stake.
- It **explains itself** in a thesis and a list of supporting signals/risks.
- Every decision — including holds and vetoes — is **anchored to HCS** with the data provenance and settlement transaction.

## 2. Perception: the agent pays for its data

The agent never scrapes the source directly. Each cycle it:

1. Calls the free `GET /api/market` to see which snapshots are fresh and what they cost.
2. Applies its own stricter freshness bound (`AGENT_MAX_DATA_AGE_SECONDS`, default 900s).
3. Quotes each chosen snapshot (`GET /api/quote/:id`).
4. Pays the x402-protected `GET /api/data/:id?at=…` with its own Hedera key.
5. Parses the delivered payload and records the `PAYMENT-RESPONSE` transaction id, price, age and payload hash.

Default feeds:

| Dataset | Feed | Role |
|---|---|---|
| 1 | Chainlink ETH/USD | risk sentiment / market context |
| 3 | Polymarket top market | the question and the crowd probability |
| 4 | HBAR/USD | Hedera-native context |

The x402 purchase is a real HTS transfer settled by the facilitator. The agent's data receipts appear on the `/sentinel` dashboard.

## 3. Decision model

### 3.1 Analyst

The analyst receives the question, the on-chain market, the paid payloads, provenance, and the guardrails. It returns strict JSON:

```json
{
  "action": "buy_yes",
  "confidence": 0.72,
  "estimatedProbability": 0.68,
  "stakeHbar": 1.0,
  "thesis": "Polymarket prices YES at 62% but the paid ETH and HBAR signals...",
  "signals": ["polymarket YES 62%", "ETH/USD 1412.29"],
  "risks": ["The market resolves on a short horizon; momentum may reverse."]
}
```

The model is asked to estimate the probability first, then compare it to the on-chain implied probability. **Edge = estimate − implied**, in basis points and in the direction of the trade. A `buy_no` is the mirror of a negative edge.

The LLM is optional. `AGENT_LLM_AGENT` is blank by default so `opencode run` uses the
runtime's default agent; the ambient `OPENCODE_AGENT` is deliberately ignored. If the LLM is
disabled, unreachable, or returns invalid JSON, a deterministic **fade-the-extremes** baseline is used: it buys NO when Polymarket YES ≥ 72%, buys YES when ≤ 28%, and holds otherwise. The record's `decision.engine` says which brain produced the call.

### 3.2 Hard guardrails (deterministic)

These run before the risk officer and cannot be overridden by an LLM:

| Check | Default | Meaning |
|---|---|---|
| `kill_switch` | no `STOP` file | emergency stop |
| `action` | not `hold` | a hold is not an execution |
| `market_open` | not resolved, before close | no late trades |
| `stake_positive` | ≥ 0.01 HBAR | no dust |
| `stake_cap` | ≤ 2 HBAR | max single trade |
| `daily_budget` | ≤ 8 HBAR/day | cumulative spend |
| `confidence` | ≥ 0.60 | model certainty |
| `edge` | ≥ 400 bps | minimum mispricing |
| `data_freshness` | ≤ 900s | every paid snapshot |
| `required_data` | ETH + Polymarket bought | no blind trades |
| `data_budget` | ≤ $12/cycle | data spend cap |
| `human_approval` | > 1.5 HBAR needs `--approve` | large-move review |

The full check list is stored per cycle and shown on the dashboard.

### 3.3 Risk officer

A second agent with its own HCS-14 identity reviews the analyst's decision, the hard-check report, the market, and the paid data. It can:

- **approve**,
- **veto**, or
- **reduce** the stake.

It can never increase the stake, and it cannot override a failed hard check. If the review model is unavailable, a deterministic verdict approves only when every hard check passed.

### 3.4 Execution

If the decision survives both layers, the agent stakes HBAR in `HalflifeMarket`, a small parimutuel binary market contract on Hedera:

```solidity
createMarket(string question, uint64 closeAt)
buyYes(uint256 marketId) payable
buyNo(uint256 marketId) payable
resolve(uint256 marketId, bool yesWins)   // creator, after close
claim(uint256 marketId)                    // winners
```

The agent is the market creator, so it can resolve the mirrored question after close. Trades are real Hedera transactions; HashScan links are stored in the cycle record. Writes use the Hedera SDK (`ContractExecuteTransaction`) rather than the EVM JSON-RPC sender path, because the agent's Hedera account has a long-zero EVM address and no alias.

## 4. Audit trail on HCS

Every cycle submits one JSON message to the agent's audit topic:

```json
{
  "schema": "halflife.sentinel.audit/v1",
  "cycleId": "cycle-...",
  "agent": { "uaid": "uaid:aid:...", "accountId": "0.0.x", "evmAddress": "0x..." },
  "riskOfficer": { "uaid": "uaid:aid:..." },
  "question": "...",
  "market": { "id": "1", "impliedYesBps": 5000, "yesPoolHbar": 1, "noPoolHbar": 1 },
  "data": [{ "dataset": "polymarket-odds", "snapshotId": "9", "ageSeconds": 20,
             "price": "4.9472 HLFUSD", "x402TransactionId": "0.0.x@...", "payloadHash": "0x..." }],
  "decision": { "action": "buy_yes", "confidence": 0.72, "estimatedProbability": 0.68,
                "thesis": "...", "signals": ["..."], "risks": ["..."], "engine": "llm" },
  "guardrails": { "ok": true, "failed": [] },
  "risk": { "approve": true, "adjustedStakeHbar": 1, "concerns": [] },
  "execution": { "side": "yes", "stakeHbar": 1, "hederaTransactionId": "0.0.x@...",
                 "evmTransactionHash": "0x...", "hashscan": "..." },
  "status": "executed"
}
```

The message is capped and reasoning fields are truncated to fit HCS; the full record is appended to `.halflife/agent/decisions.jsonl`. `npm run agent -- verify` reads the topic back from the mirror node and checks the schema.

## 5. Identity

The agent derives two **HCS-14 Universal Agent IDs** (AID target):

- `Halflife Sentinel Trader` — skills 7, 9, 10, 16, 17, 33, 37
- `Halflife Sentinel Risk Officer` — skills 9, 10, 13, 14, 16, 33, 39

The AID hash is SHA-384 over canonical JSON of exactly six fields (`registry`, `name`, `version`, `protocol`, `nativeId`, `skills`), Base58-encoded. The UAID appends `uid`, `registry`, `proto`, `nativeId` in the normative order. An HCS-11 profile is published to the identity topic.

See [identity.md](identity.md) for the compatibility assessment and ERC-8004 notes.

## 6. Commands

```bash
npm run agent:deploy            # deploy HalflifeMarket (once)
npm run agent:identity          # create HCS topics + publish HCS-11 profile
npm run agent:cycle             # one full cycle (LLM + risk officer)
npm run agent:cycle -- --no-llm # deterministic baseline
npm run agent:status            # balances, markets, identity, HCS audit
npm run agent -- markets        # recent on-chain markets
npm run agent -- verify         # recompute UAID + verify audit schema
npm run agent -- resolve <id> yes|no
npm run agent -- claim <id>
```

Useful flags for `cycle`:

| Flag | Effect |
|---|---|
| `--no-llm` | deterministic analyst + risk officer |
| `--approve` | approve a stake above the 1.5 HBAR threshold |
| `--market <id>` | trade an existing market instead of creating/reusing one |
| `--question "<text>"` | override the market question |
| `--stake <hbar>` | force the analyst's proposed stake (guardrails still apply) |
| `--json` | print the full cycle record |

## 7. Honest caveats

1. **The on-chain market is a demo venue.** It mirrors a live Polymarket question but resolves by the agent/creator, not by a trustless oracle. The hackathon judges decision quality, not P&L; do not read the market as a production prediction exchange.
2. **Freshness is poster-attested** in Halflife v1. The agent pays for recency and records the provenance, but it cannot prove the publisher did not lie about `observedAt`.
3. **The LLM is non-deterministic.** The deterministic baseline exists so the agent still works, and the audit trail records which engine was used.
4. **The two agents are roles in one process.** They have distinct HCS-14 identities and distinct prompts, but not separate keys or hosts.
5. **HCS messages are truncated.** Decision-critical fields are preserved; long reasoning is capped. The full record stays local.
6. **Testnet only by default.** Mainnet requires a funded agent account, a mainnet facilitator and a real risk review.
