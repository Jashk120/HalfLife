import { existsSync } from "node:fs";

import type { AgentConfig, CycleOptions } from "./config.ts";
import { askJson } from "./llm.ts";
import { edgeBps, polymarketDivergenceBps, type AnalystContext } from "./strategy.ts";
import type { AgentState, AnalystDecision, GuardCheck, GuardReport, RiskVerdict } from "./types.ts";

export function evaluateGuardrails(
  context: AnalystContext,
  decision: AnalystDecision,
  config: AgentConfig,
  state: AgentState,
  opts: CycleOptions,
): GuardReport {
  const checks: GuardCheck[] = [];
  const now = Math.floor(Date.now() / 1000);
  const edge = edgeBps(decision, context.market);
  const divergence = polymarketDivergenceBps(decision, context.signals);
  const dailySpent = Number(state.daily.spentHbar);
  const stake = decision.stakeHbar;

  checks.push({
    name: "kill_switch",
    ok: !existsSync(config.guardrails.killSwitchFile),
    detail: existsSync(config.guardrails.killSwitchFile)
      ? `STOP file present at ${config.guardrails.killSwitchFile}`
      : "no STOP file",
  });

  checks.push({
    name: "action",
    ok: decision.action !== "hold",
    detail: decision.action === "hold" ? "analyst chose hold" : `analyst chose ${decision.action}`,
  });

  checks.push({
    name: "market_open",
    ok: !context.market.resolved && context.market.closeAt > now,
    detail: context.market.resolved
      ? "market already resolved"
      : context.market.closeAt <= now
        ? `market closed at ${new Date(context.market.closeAt * 1000).toISOString()}`
        : `closes ${new Date(context.market.closeAt * 1000).toISOString()}`,
  });

  checks.push({
    name: "stake_positive",
    ok: stake >= 0.01,
    detail: `stake ${stake} HBAR`,
  });

  checks.push({
    name: "stake_cap",
    ok: stake <= config.guardrails.maxStakeHbar,
    detail: `stake ${stake} HBAR / cap ${config.guardrails.maxStakeHbar} HBAR`,
  });

  checks.push({
    name: "daily_budget",
    ok: dailySpent + stake <= config.guardrails.dailyBudgetHbar,
    detail: `spent ${dailySpent} + ${stake} HBAR / budget ${config.guardrails.dailyBudgetHbar} HBAR`,
  });

  checks.push({
    name: "confidence",
    ok: decision.confidence >= config.guardrails.minConfidence,
    detail: `${decision.confidence} / min ${config.guardrails.minConfidence}`,
  });

  checks.push({
    name: "edge",
    ok: edge >= config.guardrails.minEdgeBps,
    detail: `${edge} bps vs on-chain / min ${config.guardrails.minEdgeBps} bps${divergence === null ? "" : `; ${divergence} bps vs Polymarket`}`,
  });

  const stale = context.purchases.filter((purchase) => now - purchase.observedAt > config.guardrails.maxDataAgeSeconds);
  checks.push({
    name: "data_freshness",
    ok: context.purchases.length > 0 && stale.length === 0,
    detail:
      context.purchases.length === 0
        ? "no data was purchased"
        : stale.length === 0
          ? `${context.purchases.length} paid snapshots, all <= ${config.guardrails.maxDataAgeSeconds}s`
          : `stale: ${stale.map((purchase) => purchase.datasetSlug).join(", ")}`,
  });

  if (config.guardrails.requireFreshData) {
    checks.push({
      name: "required_data",
      ok: ["eth-usd-spot", "polymarket-odds"].every((slug) => context.purchases.some((purchase) => purchase.datasetSlug === slug)),
      detail: context.purchases.length
        ? `got ${context.purchases.map((purchase) => purchase.datasetSlug).join(", ")}`
        : "no paid signals",
    });
  }

  checks.push({
    name: "data_budget",
    ok: context.purchases.reduce((sum, purchase) => sum + Number(purchase.priceUsd), 0) <= config.guardrails.maxDataUsdPerCycle,
    detail: `${context.purchases.reduce((sum, purchase) => sum + Number(purchase.priceUsd), 0).toFixed(4)} / ${config.guardrails.maxDataUsdPerCycle} USD`,
  });

  checks.push({
    name: "human_approval",
    ok:
      stake <= config.guardrails.approvalThresholdHbar ||
      config.guardrails.autoApprove ||
      opts.approve,
    detail:
      stake <= config.guardrails.approvalThresholdHbar
        ? `${stake} HBAR <= auto-approve threshold ${config.guardrails.approvalThresholdHbar} HBAR`
        : opts.approve || config.guardrails.autoApprove
          ? "large move explicitly approved"
          : `${stake} HBAR > ${config.guardrails.approvalThresholdHbar} HBAR; rerun with --approve`,
  });

  const reasons = checks.filter((check) => !check.ok).map((check) => `${check.name}: ${check.detail}`);
  return { ok: reasons.length === 0, checks, reasons };
}

const RISK_SYSTEM = `You are the risk-officer half of Halflife Sentinel. The analyst has proposed a trade.
You may VETO it or REDUCE the stake. You may never increase the stake. Hard guardrails have already
been evaluated; you cannot override a failed guardrail. Judge whether the thesis is supported by the
paid data, whether the edge is credible, and whether the risks are understood. Be skeptical but do not
invent facts. Output ONLY JSON:
{"approve":true|false,"adjustedStakeHbar":0.0,"concerns":["..."]}`;

function deterministicVerdict(decision: AnalystDecision, guard: GuardReport): RiskVerdict {
  if (!guard.ok) {
    return {
      approve: false,
      adjustedStakeHbar: 0,
      concerns: guard.reasons,
      engine: "deterministic",
    };
  }
  return {
    approve: true,
    adjustedStakeHbar: decision.stakeHbar,
    concerns: [],
    engine: "deterministic",
  };
}

function parseVerdict(
  raw: unknown,
  decision: AnalystDecision,
  guard: GuardReport,
): RiskVerdict | null {
  if (raw === null || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.approve !== "boolean") return null;
  const adjusted = Number(value.adjustedStakeHbar);
  const concerns = Array.isArray(value.concerns)
    ? value.concerns.filter((entry): entry is string => typeof entry === "string").slice(0, 8)
    : [];

  return {
    approve: value.approve && guard.ok,
    adjustedStakeHbar: Number.isFinite(adjusted)
      ? Math.max(0, Math.min(decision.stakeHbar, adjusted))
      : decision.stakeHbar,
    concerns,
    engine: "llm",
  };
}

export async function riskReview(
  context: AnalystContext,
  decision: AnalystDecision,
  guard: GuardReport,
  config: AgentConfig,
  opts: CycleOptions,
): Promise<RiskVerdict> {
  if (!guard.ok) return deterministicVerdict(decision, guard);
  if (!opts.useLlm || !config.llm.enabled) return deterministicVerdict(decision, guard);

  const prompt = [
    "ANALYST DECISION:",
    JSON.stringify(decision, null, 2),
    "",
    "HARD GUARDRAILS:",
    JSON.stringify(guard, null, 2),
    "",
    "MARKET:",
    JSON.stringify(context.market, null, 2),
    "",
    "PAID DATA:",
    JSON.stringify(
      context.purchases.map((purchase) => ({
        dataset: purchase.datasetSlug,
        ageSeconds: purchase.ageSeconds,
        pricePaid: purchase.priceUsd,
        payloadHash: purchase.payloadHash,
      })),
      null,
      2,
    ),
    "",
    "SIGNALS:",
    JSON.stringify(context.signals, null, 2),
    "",
    `Edge vs on-chain: ${edgeBps(decision, context.market)} bps. Divergence vs Polymarket: ${polymarketDivergenceBps(decision, context.signals) ?? "n/a"} bps.`,
    "",
    "Return the JSON verdict now.",
  ].join("\n");

  try {
    const answer = await askJson<Record<string, unknown>>(config.llm, {
      system: RISK_SYSTEM,
      prompt,
      title: "halflife-sentinel-risk",
      stateDir: config.stateDir,
    });
    const verdict = parseVerdict(answer.json, decision, guard);
    if (!verdict) {
      return { ...deterministicVerdict(decision, guard), engine: "deterministic", model: null };
    }
    verdict.model = answer.model;
    return verdict;
  } catch {
    return { ...deterministicVerdict(decision, guard), model: null };
  }
}
