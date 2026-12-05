import type { AgentConfig, CycleOptions } from "./config.ts";
import { askJson } from "./llm.ts";
import type { AnalystDecision, DataPurchase, MarketView, Signals } from "./types.ts";

export type AnalystContext = {
  question: string;
  closeAt: number;
  market: MarketView;
  signals: Signals;
  purchases: DataPurchase[];
  missing: string[];
};

const SYSTEM = `You are the analyst half of Halflife Sentinel, an autonomous prediction-market agent on Hedera.
You receive fresh market data that the agent paid for over x402, plus the current on-chain market.
Your job is to estimate the probability that the market question resolves YES, then decide whether the
current on-chain price offers a real edge after uncertainty.

Rules:
- Reason only from the supplied data and general knowledge. Never invent a number.
- Compare your estimate to the on-chain implied YES probability. Edge is (estimate - implied).
- Trade only when |edge| is at least the configured minimum and your confidence is at least the minimum.
- Otherwise return action "hold". A hold is a successful decision, not a failure.
- Stake small. Never exceed the configured maximum stake.
- Be explicit about which signals support or contradict your view.
- Output ONLY a JSON object with this exact shape:
{"action":"buy_yes"|"buy_no"|"hold","confidence":0.0,"estimatedProbability":0.0,"stakeHbar":0.0,"thesis":"...","signals":["..."],"risks":["..."]}`;

export function buildAnalystPrompt(context: AnalystContext, config: AgentConfig): string {
  const now = Math.floor(Date.now() / 1000);
  const data = context.purchases.map((purchase) => ({
    dataset: purchase.datasetSlug,
    snapshotId: purchase.snapshotId,
    ageSeconds: Math.max(0, now - purchase.observedAt),
    pricePaid: `${purchase.priceUsd} ${purchase.asset}`,
    x402Transaction: purchase.transactionId,
    payloadHash: purchase.payloadHash,
  }));

  return [
    "TASK: estimate the probability and make one trading decision.",
    "",
    `MARKET QUESTION: ${context.question}`,
    `ON-CHAIN MARKET: id=${context.market.id} closeAt=${new Date(context.closeAt * 1000).toISOString()}`,
    `ON-CHAIN PRICE: implied YES ${(context.market.impliedYesBps / 100).toFixed(2)}% (yes pool ${context.market.yesPoolHbar} HBAR, no pool ${context.market.noPoolHbar} HBAR)`,
    `GUARDRAILS: minConfidence=${config.guardrails.minConfidence}, minEdgeBps=${config.guardrails.minEdgeBps}, maxStakeHbar=${config.guardrails.maxStakeHbar}`,
    "",
    "FRESH DATA THE AGENT JUST BOUGHT (provenance included):",
    JSON.stringify(data, null, 2),
    "",
    "SIGNALS:",
    JSON.stringify(context.signals, null, 2),
    "",
    context.missing.length ? `MISSING DATA: ${context.missing.join("; ")}` : "MISSING DATA: none",
    "",
    "Return the JSON object now.",
  ].join("\n");
}

function asNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asStrings(value: unknown, fallback: string[] = []): string[] {
  if (!Array.isArray(value)) return fallback;
  return value.filter((entry): entry is string => typeof entry === "string").slice(0, 10);
}

export function parseDecision(raw: unknown, config: AgentConfig): AnalystDecision | null {
  if (raw === null || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const action = value.action;
  if (action !== "buy_yes" && action !== "buy_no" && action !== "hold") return null;

  const confidence = Math.min(1, Math.max(0, asNumber(value.confidence, 0)));
  const estimatedProbability = Math.min(1, Math.max(0, asNumber(value.estimatedProbability, 0.5)));
  const stakeHbar = Math.min(config.guardrails.maxStakeHbar * 2, Math.max(0, asNumber(value.stakeHbar, 0)));
  const thesis = typeof value.thesis === "string" && value.thesis.trim() ? value.thesis.trim() : "No thesis supplied.";
  const signals = asStrings(value.signals);
  const risks = asStrings(value.risks);

  return {
    action,
    confidence,
    estimatedProbability,
    stakeHbar: action === "hold" ? 0 : stakeHbar,
    thesis,
    signals,
    risks,
    engine: "llm",
  };
}

/** Deterministic baseline used when the LLM is disabled or unreachable. */
export function fallbackDecision(context: AnalystContext, config: AgentConfig): AnalystDecision {
  const polymarket = context.signals.polymarket;
  const base = polymarket?.yesPrice ?? 0.5;

  if (polymarket && base >= 0.72) {
    return {
      action: "buy_no",
      confidence: 0.62,
      estimatedProbability: Math.max(0.05, base - 0.1),
      stakeHbar: Math.min(1, config.guardrails.maxStakeHbar * 0.5),
      thesis: `Fade an extreme: Polymarket prices YES at ${(base * 100).toFixed(1)}%, above the 72% threshold. The deterministic baseline sells overconfidence.`,
      signals: [`polymarket YES ${(base * 100).toFixed(1)}%`, `volume24h ${polymarket.volume24hr}`],
      risks: ["Momentum can persist; the baseline has no news model."],
      engine: "fallback",
      model: null,
    };
  }

  if (polymarket && base <= 0.28) {
    return {
      action: "buy_yes",
      confidence: 0.62,
      estimatedProbability: Math.min(0.95, base + 0.1),
      stakeHbar: Math.min(1, config.guardrails.maxStakeHbar * 0.5),
      thesis: `Fade an extreme: Polymarket prices YES at ${(base * 100).toFixed(1)}%, below the 28% threshold. The deterministic baseline buys the neglected side.`,
      signals: [`polymarket YES ${(base * 100).toFixed(1)}%`, `volume24h ${polymarket.volume24hr}`],
      risks: ["A low probability can be correct; no news model is applied."],
      engine: "fallback",
      model: null,
    };
  }

  return {
    action: "hold",
    confidence: 0.5,
    estimatedProbability: base,
    stakeHbar: 0,
    thesis: polymarket
      ? `Polymarket prices YES at ${(base * 100).toFixed(1)}%, inside the fade-the-extremes band; no edge without a live LLM.`
      : "No Polymarket signal was purchased; the deterministic baseline has no view.",
    signals: polymarket ? [`polymarket YES ${(base * 100).toFixed(1)}%`] : [],
    risks: ["LLM disabled or unreachable."],
    engine: "fallback",
    model: null,
  };
}

export type DecisionOutcome = {
  decision: AnalystDecision;
  note?: string;
};

export async function decide(
  context: AnalystContext,
  config: AgentConfig,
  opts: CycleOptions,
): Promise<DecisionOutcome> {
  if (!opts.useLlm || !config.llm.enabled) {
    return { decision: fallbackDecision(context, config), note: "LLM disabled; deterministic baseline used." };
  }

  try {
    const answer = await askJson<Record<string, unknown>>(config.llm, {
      system: SYSTEM,
      prompt: buildAnalystPrompt(context, config),
      title: "halflife-sentinel-analyst",
      stateDir: config.stateDir,
    });
    const decision = parseDecision(answer.json, config);
    if (!decision) {
      return {
        decision: fallbackDecision(context, config),
        note: `LLM returned no usable JSON (${answer.text.slice(0, 160)}); deterministic baseline used.`,
      };
    }
    decision.engine = "llm";
    decision.model = answer.model;
    if (opts.forceStakeHbar !== undefined) decision.stakeHbar = Math.max(0, opts.forceStakeHbar);
    return { decision };
  } catch (error) {
    return {
      decision: fallbackDecision(context, config),
      note: `LLM unavailable (${error instanceof Error ? error.message : String(error)}); deterministic baseline used.`,
    };
  }
}

export function edgeBps(decision: AnalystDecision, market: MarketView): number {
  const implied = market.impliedYesBps / 10_000;
  const raw = (decision.estimatedProbability - implied) * 10_000;
  // A buy_no is the mirror: its edge is (implied - estimate).
  if (decision.action === "buy_no") return Math.round(-raw);
  if (decision.action === "buy_yes") return Math.round(raw);
  return 0;
}

export function polymarketDivergenceBps(decision: AnalystDecision, signals: Signals): number | null {
  const polymarket = signals.polymarket;
  if (!polymarket) return null;
  return Math.round((decision.estimatedProbability - polymarket.yesPrice) * 10_000);
}
