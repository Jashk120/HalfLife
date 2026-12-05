import { describe, expect, it } from "vitest";

import { base58Encode } from "../agent/src/base58.ts";
import type { AgentConfig } from "../agent/src/config.ts";
import { deriveAid, deriveUaid, verifyUaid, type AgentIdentityInput } from "../agent/src/hcs14.ts";
import { evaluateGuardrails } from "../agent/src/risk.ts";
import { fallbackDecision, edgeBps, type AnalystContext } from "../agent/src/strategy.ts";
import type { AgentState, AnalystDecision, DataPurchase, MarketView } from "../agent/src/types.ts";

const input: AgentIdentityInput = {
  registry: "hol",
  name: "Support Agent",
  version: "1.0.0",
  protocol: "hcs-10",
  nativeId: "hedera:testnet:0.0.123456",
  skills: [17, 0],
};

function config(): AgentConfig {
  return {
    network: "hedera:testnet",
    chainId: 296,
    rpcUrl: "https://testnet.hashio.io/api",
    appBaseUrl: "http://localhost:3000",
    accountId: "0.0.1",
    privateKey: "0x01",
    stateDir: "/tmp/halflife-agent-test",
    marketAddress: "0x0000000000000000000000000000000000000001",
    contractId: null,
    auditTopicId: null,
    identityTopicId: null,
    questionOverride: null,
    marketHours: 1,
    guardrails: {
      maxStakeHbar: 2,
      dailyBudgetHbar: 8,
      maxDataUsdPerSnapshot: 1,
      maxDataUsdPerCycle: 3,
      minConfidence: 0.6,
      minEdgeBps: 400,
      maxDataAgeSeconds: 900,
      approvalThresholdHbar: 1.5,
      autoApprove: false,
      requireFreshData: true,
      killSwitchFile: "/tmp/halflife-agent-test/STOP-does-not-exist",
      allowedDatasets: ["1", "3", "4"],
    },
    llm: { enabled: false, model: "test", agent: "general", timeoutMs: 1000 },
    halflife: {
      network: "hedera:testnet",
      facilitatorUrl: "https://x402.org/facilitator",
      publicBaseUrl: "http://localhost:3000",
      asset: { id: "0.0.1", symbol: "HLFUSD", decimals: 6 },
      buyer: null,
      seller: null,
      quoteTtlSeconds: 300,
      quoteFutureSkewSeconds: 5,
      demandEnabled: false,
      dataDir: "/tmp/halflife-agent-test",
      allowedDatasets: new Set(["1"]),
      maxBuyAtomic: 1_000_000n,
      hourlyBudgetAtomic: 10_000_000n,
      hbarUsd: 0.2,
    },
  };
}

const purchase: DataPurchase = {
  datasetId: "1",
  datasetSlug: "eth-usd-spot",
  snapshotId: "1",
  ageSeconds: 30,
  priceUsd: "0.25",
  priceAtomic: "250000",
  asset: "HLFUSD",
  transactionId: "0.0.1@1",
  hashscanUrl: null,
  payloadHash: "0xabc",
  observedAt: Math.floor(Date.now() / 1000) - 30,
};

const polymarketPurchase: DataPurchase = {
  ...purchase,
  datasetId: "3",
  datasetSlug: "polymarket-odds",
  snapshotId: "3",
};

const market: MarketView = {
  id: "1",
  question: "Will ETH close higher?",
  creator: "0x0000000000000000000000000000000000000001",
  createdAt: Math.floor(Date.now() / 1000) - 60,
  closeAt: Math.floor(Date.now() / 1000) + 3600,
  resolved: false,
  yesWins: false,
  yesPoolHbar: 1,
  noPoolHbar: 1,
  impliedYesBps: 5000,
};

function context(): AnalystContext {
  return {
    question: market.question,
    closeAt: market.closeAt,
    market,
    signals: {
      polymarket: {
        question: "Will ETH close higher?",
        outcomes: ["Yes", "No"],
        outcomePrices: ["0.62", "0.38"],
        yesPrice: 0.62,
        volume24hr: 1000,
        endDate: "2026-12-31",
        conditionId: "0x1",
      },
      ethUsd: { price: 3000, updatedAt: Math.floor(Date.now() / 1000), roundId: "1" },
    },
    purchases: [purchase, polymarketPurchase],
    missing: [],
  };
}

function decision(overrides: Partial<AnalystDecision> = {}): AnalystDecision {
  return {
    action: "buy_yes",
    confidence: 0.8,
    estimatedProbability: 0.66,
    stakeHbar: 1,
    thesis: "Test",
    signals: [],
    risks: [],
    engine: "llm",
    model: "test",
    ...overrides,
  };
}

function state(spentHbar = "0"): AgentState {
  return {
    version: 1,
    cycles: 0,
    lastCycleAt: null,
    daily: { date: "2026-01-01", spentHbar, dataSpendUsd: "0" },
    contract: null,
    markets: [],
    last: null,
  };
}

describe("HCS-14", () => {
  it("encodes base58 deterministically with leading zeros", () => {
    expect(base58Encode(new Uint8Array([0, 0, 1]))).toBe("112");
    expect(base58Encode(new Uint8Array())).toBe("");
  });

  it("produces the canonical JSON from the spec test vector", () => {
    const derived = deriveAid(input);
    expect(derived.canonical).toBe(
      '{"name":"Support Agent","nativeId":"hedera:testnet:0.0.123456","protocol":"hcs-10","registry":"hol","skills":[0,17],"version":"1.0.0"}',
    );
    expect(derived.aid.startsWith("uaid:aid:")).toBe(true);
  });

  it("normalizes case, whitespace and skill order", () => {
    const a = deriveAid(input);
    const b = deriveAid({
      ...input,
      registry: " HOL ",
      protocol: "HCS-10",
      name: " Support Agent ",
      skills: [17, 0],
    });
    expect(a.aid).toBe(b.aid);
  });

  it("builds UAID parameters in normative order and verifies the hash", () => {
    const derived = deriveUaid(input, {
      uid: "0.0.9@0.0.123456",
      registry: "hol",
      proto: "hcs-10",
      nativeId: "hedera:testnet:0.0.123456",
    });
    expect(derived.uaid).toContain(";uid=0.0.9@0.0.123456;registry=hol;proto=hcs-10;nativeId=hedera:testnet:0.0.123456");
    expect(verifyUaid(derived.uaid, input)).toBe(true);
    expect(verifyUaid(derived.uaid, { ...input, name: "Other Agent" })).toBe(false);
  });

  it("rejects reserved skill ids", () => {
    expect(() => deriveAid({ ...input, skills: [40] })).toThrow(/reserved/);
  });
});

describe("analyst fallback", () => {
  it("fades extreme Polymarket odds", () => {
    const ctx = context();
    ctx.signals.polymarket!.yesPrice = 0.8;
    expect(fallbackDecision(ctx, config()).action).toBe("buy_no");
    ctx.signals.polymarket!.yesPrice = 0.2;
    expect(fallbackDecision(ctx, config()).action).toBe("buy_yes");
    ctx.signals.polymarket!.yesPrice = 0.5;
    expect(fallbackDecision(ctx, config()).action).toBe("hold");
  });

  it("computes edge in the direction of the trade", () => {
    expect(edgeBps(decision({ action: "buy_yes", estimatedProbability: 0.66 }), market)).toBe(1600);
    expect(edgeBps(decision({ action: "buy_no", estimatedProbability: 0.34 }), market)).toBe(1600);
    expect(edgeBps(decision({ action: "buy_yes", estimatedProbability: 0.4 }), market)).toBe(-1000);
  });
});

describe("guardrails", () => {
  it("approves a small, well-supported trade", () => {
    const report = evaluateGuardrails(context(), decision(), config(), state(), { useLlm: false, approve: false });
    expect(report.ok).toBe(true);
  });

  it("blocks low confidence, low edge and oversized stakes", () => {
    const lowConfidence = evaluateGuardrails(context(), decision({ confidence: 0.2 }), config(), state(), { useLlm: false, approve: false });
    expect(lowConfidence.ok).toBe(false);
    expect(lowConfidence.reasons.join(" ")).toContain("confidence");

    const lowEdge = evaluateGuardrails(context(), decision({ estimatedProbability: 0.51 }), config(), state(), { useLlm: false, approve: false });
    expect(lowEdge.reasons.join(" ")).toContain("edge");

    const oversized = evaluateGuardrails(context(), decision({ stakeHbar: 5 }), config(), state(), { useLlm: false, approve: false });
    expect(oversized.reasons.join(" ")).toContain("stake_cap");
  });

  it("requires explicit approval above the threshold", () => {
    const blocked = evaluateGuardrails(context(), decision({ stakeHbar: 2 }), config(), state(), { useLlm: false, approve: false });
    expect(blocked.reasons.join(" ")).toContain("human_approval");
    const approved = evaluateGuardrails(context(), decision({ stakeHbar: 2 }), config(), state(), { useLlm: false, approve: true });
    expect(approved.ok).toBe(true);
  });

  it("blocks stale data and an exhausted daily budget", () => {
    const stale = context();
    stale.purchases[0] = { ...stale.purchases[0], observedAt: Math.floor(Date.now() / 1000) - 5000 };
    const staleReport = evaluateGuardrails(stale, decision(), config(), state(), { useLlm: false, approve: false });
    expect(staleReport.reasons.join(" ")).toContain("data_freshness");

    const budget = evaluateGuardrails(context(), decision(), config(), state("7.5"), { useLlm: false, approve: false });
    expect(budget.reasons.join(" ")).toContain("daily_budget");
  });
});
