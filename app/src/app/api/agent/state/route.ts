import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { NextResponse } from "next/server";

import type { AgentIdentity, AgentState, CycleRecord } from "@halflife/agent";
import { readAgentConfig } from "@halflife/agent/config";
import { balanceHbar, marketCount, readMarket } from "@halflife/agent/chain";
import { findRepoRoot, loadHalflifeEnv, mirrorNodeUrl } from "@halflife/core";

export const dynamic = "force-dynamic";

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function readJsonl<T>(path: string, limit: number): T[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .slice(-limit)
      .map((line) => JSON.parse(line) as T);
  } catch {
    return [];
  }
}

type AuditMessage = { sequenceNumber: string; consensusTimestamp: string; message: Record<string, unknown> };

async function readAudit(network: string, topicId: string, limit: number): Promise<AuditMessage[]> {
  try {
    const response = await fetch(`${mirrorNodeUrl(network)}/api/v1/topics/${topicId}/messages?limit=${limit}&order=desc`, {
      headers: { accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) return [];
    const body = (await response.json()) as {
      messages?: Array<{ sequence_number: number; consensus_timestamp: string; message: string }>;
    };
    return (body.messages ?? []).map((entry) => {
      const text = Buffer.from(entry.message, "base64").toString("utf8");
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = { raw: text };
      }
      return {
        sequenceNumber: String(entry.sequence_number),
        consensusTimestamp: entry.consensus_timestamp,
        message: parsed,
      };
    });
  } catch {
    return [];
  }
}

export async function GET() {
  loadHalflifeEnv();
  const config = readAgentConfig();
  const dir = config.stateDir;
  const identity = existsSync(join(dir, "identity.json")) ? readJson<AgentIdentity | null>(join(dir, "identity.json"), null) : null;
  const state = readJson<AgentState | null>(join(dir, "state.json"), null);
  const decisions = readJsonl<CycleRecord>(join(dir, "decisions.jsonl"), 20).reverse();

  const audit = identity ? await readAudit(identity.network, identity.auditTopicId, 12) : [];

  let markets: Array<Awaited<ReturnType<typeof readMarket>> | null> = [];
  let balance: number | null = null;
  try {
    const count = await marketCount(config);
    for (let id = count; id >= Math.max(1, count - 8); id -= 1) {
      markets.push(await readMarket(config, BigInt(id)));
    }
    balance = await balanceHbar(config);
  } catch {
    markets = [];
  }

  return NextResponse.json(
    {
      ok: true,
      network: config.network,
      accountId: config.accountId,
      contract: config.marketAddress,
      guardrails: {
        maxStakeHbar: config.guardrails.maxStakeHbar,
        dailyBudgetHbar: config.guardrails.dailyBudgetHbar,
        maxDataUsdPerSnapshot: config.guardrails.maxDataUsdPerSnapshot,
        maxDataUsdPerCycle: config.guardrails.maxDataUsdPerCycle,
        minConfidence: config.guardrails.minConfidence,
        minEdgeBps: config.guardrails.minEdgeBps,
        maxDataAgeSeconds: config.guardrails.maxDataAgeSeconds,
        approvalThresholdHbar: config.guardrails.approvalThresholdHbar,
        autoApprove: config.guardrails.autoApprove,
      },
      llm: { enabled: config.llm.enabled, model: config.llm.model },
      identity,
      state,
      decisions,
      audit,
      markets,
      balanceHbar: balance,
      links: identity
        ? {
            identityTopic: `https://hashscan.io/${identity.network.includes("mainnet") ? "mainnet" : "testnet"}/topic/${identity.identityTopicId}`,
            auditTopic: `https://hashscan.io/${identity.network.includes("mainnet") ? "mainnet" : "testnet"}/topic/${identity.auditTopicId}`,
          }
        : null,
    },
    { headers: { "cache-control": "no-store" } },
  );
}
