import type { AgentConfig, CycleOptions } from "./config.ts";
import { submitAudit } from "./audit.ts";
import { accountEvmAddress, createMarket, findOpenMarket, placeBet } from "./chain.ts";
import { truncate } from "./hedera.ts";
import { ensureIdentity } from "./identity.ts";
import { perceive } from "./perception.ts";
import { evaluateGuardrails, riskReview } from "./risk.ts";
import { decide, type AnalystContext } from "./strategy.ts";
import { currentState, recordCycle } from "./state.ts";
import type { CycleRecord, ExecutionResult, MarketView, Perception, RiskVerdict } from "./types.ts";

export type CycleEvent =
  | { stage: "identity"; detail: string }
  | { stage: "perception"; detail: string; perception: Perception }
  | { stage: "market"; detail: string; market: MarketView; created: boolean }
  | { stage: "analyst"; detail: string }
  | { stage: "guardrails"; detail: string }
  | { stage: "risk"; detail: string }
  | { stage: "execution"; detail: string; execution: ExecutionResult }
  | { stage: "audit"; detail: string };

export type CycleDeps = {
  onEvent?: (event: CycleEvent) => void;
};

function defaultQuestion(perception: Perception, hours: number): string {
  const polymarket = perception.signals.polymarket;
  if (polymarket?.question) return truncate(polymarket.question, 220);
  const hbar = perception.signals.hbarUsd;
  if (hbar?.price) {
    const threshold = (hbar.price * 0.995).toFixed(5);
    return `Will HBAR/USD be above $${threshold} in ${hours} hour(s)?`;
  }
  const eth = perception.signals.ethUsd;
  if (eth?.price) {
    const threshold = (eth.price * 0.995).toFixed(2);
    return `Will ETH/USD be above $${threshold} in ${hours} hour(s)?`;
  }
  return `Will the next Halflife Sentinel cycle produce a winning trade?`;
}

/**
 * One full autonomous decision cycle:
 * perceive (pay x402) -> analyst -> guardrails -> risk officer -> execute -> HCS audit.
 */
export async function runCycle(
  config: AgentConfig,
  opts: CycleOptions,
  deps: CycleDeps = {},
): Promise<CycleRecord> {
  if (!config.marketAddress) {
    throw new Error("No market contract configured. Run `npm run agent:deploy` or set AGENT_MARKET_ADDRESS.");
  }

  const started = Date.now();
  const emit = deps.onEvent ?? (() => {});
  const evmAddress = await accountEvmAddress(config);

  const { identity } = await ensureIdentity(config, evmAddress);
  emit({
    stage: "identity",
    detail: `${identity.trader.uaid.split(";")[0]} · audit topic ${identity.auditTopicId}`,
  });

  const perception = await perceive(config);
  emit({
    stage: "perception",
    detail:
      perception.purchases.length > 0
        ? `${perception.purchases.length} paid snapshots · ${perception.dataSpendUsd.toFixed(4)} ${config.halflife.asset.symbol}`
        : `no data purchased${perception.missing.length ? `: ${perception.missing.join("; ")}` : ""}`,
    perception,
  });
  if (perception.purchases.length === 0) {
    throw new Error(
      `No fresh data was purchased. ${perception.missing.join("; ") || "Run `npm run ingest` / `npm run seller` to post fresh snapshots."}`,
    );
  }

  let market: MarketView | null = null;
  let created = false;
  let question: string;

  if (opts.marketId) {
    market = await findOpenMarket(config, { marketId: opts.marketId });
    question = opts.question ?? market?.question ?? defaultQuestion(perception, config.marketHours);
  } else {
    question = opts.question ?? config.questionOverride ?? defaultQuestion(perception, config.marketHours);
    market = await findOpenMarket(config, { question });
  }

  if (!market) {
    const closeAt = Math.floor(Date.now() / 1000) + Math.max(5, Math.round(config.marketHours * 3600));
    market = await createMarket(config, question, closeAt);
    created = true;
  }

  emit({
    stage: "market",
    detail: `#${market.id} "${truncate(market.question, 100)}" · implied YES ${(market.impliedYesBps / 100).toFixed(2)}%${created ? " · created" : " · reused"}`,
    market,
    created,
  });

  const context: AnalystContext = {
    question: market.question,
    closeAt: market.closeAt,
    market,
    signals: perception.signals,
    purchases: perception.purchases,
    missing: perception.missing,
  };

  emit({ stage: "analyst", detail: `asking ${config.llm.model}${opts.useLlm ? "" : " (LLM disabled, baseline)"}…` });
  const { decision, note: decisionNote } = await decide(context, config, opts);
  emit({
    stage: "analyst",
    detail: `${decision.action} · confidence ${decision.confidence.toFixed(2)} · P(YES) ${decision.estimatedProbability.toFixed(2)} · stake ${decision.stakeHbar} HBAR (${decision.engine})`,
  });

  const state = currentState();
  const guard = evaluateGuardrails(context, decision, config, state, opts);
  emit({
    stage: "guardrails",
    detail: guard.ok ? `${guard.checks.length}/${guard.checks.length} checks passed` : `blocked: ${guard.reasons.join("; ")}`,
  });

  const risk: RiskVerdict = await riskReview(context, decision, guard, config, opts);
  emit({
    stage: "risk",
    detail: risk.approve
      ? `approved · stake ${risk.adjustedStakeHbar} HBAR${risk.concerns.length ? ` · ${risk.concerns.length} concern(s)` : ""}`
      : `vetoed${risk.concerns.length ? `: ${risk.concerns.join("; ")}` : ""}`,
  });

  let execution: ExecutionResult | null = null;
  let status: CycleRecord["status"] = "blocked";
  let note = [decisionNote, risk.concerns.length ? `risk: ${risk.concerns.join("; ")}` : null]
    .filter(Boolean)
    .join(" | ");

  if (decision.action === "hold") {
    status = "hold";
  } else if (guard.ok && risk.approve) {
    const finalStake = Math.min(decision.stakeHbar, risk.adjustedStakeHbar, config.guardrails.maxStakeHbar);
    if (finalStake < 0.01) {
      status = "blocked";
      note = [note, "final stake below the 0.01 HBAR minimum"].filter(Boolean).join(" | ");
    } else {
      try {
        execution = await placeBet(
          config,
          BigInt(market.id),
          decision.action === "buy_yes" ? "yes" : "no",
          Number(finalStake.toFixed(8)),
        );
        status = "executed";
        emit({
          stage: "execution",
          detail: `${execution.side.toUpperCase()} ${execution.stakeHbar} HBAR · ${execution.transactionId}`,
          execution,
        });
      } catch (error) {
        status = "failed";
        note = [note, `execution failed: ${error instanceof Error ? error.message : String(error)}`]
          .filter(Boolean)
          .join(" | ");
      }
    }
  }

  const record: CycleRecord = {
    version: 1,
    cycleId: `cycle-${started}-${Math.random().toString(36).slice(2, 8)}`,
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date().toISOString(),
    network: config.network,
    accountId: config.accountId,
    evmAddress,
    agentUaid: identity.trader.uaid,
    riskUaid: identity.riskOfficer.uaid,
    question: market.question,
    marketId: market.id,
    market,
    purchases: perception.purchases,
    signals: perception.signals,
    decision,
    guardrails: guard,
    risk,
    execution,
    audit: null,
    status,
    note: note || undefined,
  };

  try {
    record.audit = await submitAudit(config, identity, record);
    emit({
      stage: "audit",
      detail: `HCS ${record.audit.topicId} #${record.audit.sequenceNumber}`,
    });
  } catch (error) {
    note = [note, `HCS audit failed: ${error instanceof Error ? error.message : String(error)}`].filter(Boolean).join(" | ");
    record.note = note;
  }

  recordCycle(record);
  return record;
}
