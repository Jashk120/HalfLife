import type { AgentConfig } from "./config.ts";
import { fitHcsMessage, hederaClient, readTopicMessages, submitTopicMessage, topicMessageUrl, truncate } from "./hedera.ts";
import type { AgentIdentity, AuditRef, CycleRecord } from "./types.ts";

type AuditContext = {
  identity: AgentIdentity;
  record: CycleRecord;
};

function buildAuditMessage({ identity, record }: AuditContext, limits: { reasoningChars: number; listItems: number }): string {
  return JSON.stringify({
    schema: "halflife.sentinel.audit/v1",
    cycleId: record.cycleId,
    createdAt: record.finishedAt,
    network: record.network,
    agent: {
      uaid: identity.trader.uaid,
      accountId: identity.accountId,
      evmAddress: identity.evmAddress,
      identityTopicId: identity.identityTopicId,
    },
    riskOfficer: { uaid: identity.riskOfficer.uaid },
    question: truncate(record.question, 240),
    market: record.market
      ? {
          id: record.market.id,
          impliedYesBps: record.market.impliedYesBps,
          yesPoolHbar: record.market.yesPoolHbar,
          noPoolHbar: record.market.noPoolHbar,
          closeAt: record.market.closeAt,
        }
      : null,
    data: record.purchases.map((purchase) => ({
      dataset: purchase.datasetSlug,
      snapshotId: purchase.snapshotId,
      ageSeconds: purchase.ageSeconds,
      price: `${purchase.priceUsd} ${purchase.asset}`,
      x402TransactionId: purchase.transactionId,
      payloadHash: purchase.payloadHash,
    })),
    signals: {
      polymarketYes: record.signals.polymarket?.yesPrice ?? null,
      polymarketQuestion: record.signals.polymarket?.question ? truncate(record.signals.polymarket.question, 180) : null,
      ethUsd: record.signals.ethUsd?.price ?? null,
      hbarUsd: record.signals.hbarUsd?.price ?? null,
    },
    decision: {
      action: record.decision.action,
      confidence: record.decision.confidence,
      estimatedProbability: record.decision.estimatedProbability,
      proposedStakeHbar: record.decision.stakeHbar,
      thesis: truncate(record.decision.thesis, limits.reasoningChars),
      signals: record.decision.signals.slice(0, limits.listItems).map((entry) => truncate(entry, 160)),
      risks: record.decision.risks.slice(0, limits.listItems).map((entry) => truncate(entry, 160)),
      engine: record.decision.engine ?? null,
      model: record.decision.model ?? null,
    },
    guardrails: {
      ok: record.guardrails.ok,
      failed: record.guardrails.reasons.slice(0, limits.listItems).map((entry) => truncate(entry, 160)),
    },
    risk: {
      approve: record.risk.approve,
      adjustedStakeHbar: record.risk.adjustedStakeHbar,
      concerns: record.risk.concerns.slice(0, limits.listItems).map((entry) => truncate(entry, 160)),
      engine: record.risk.engine,
    },
    execution: record.execution
      ? {
          side: record.execution.side,
          stakeHbar: record.execution.stakeHbar,
          hederaTransactionId: record.execution.transactionId,
          evmTransactionHash: record.execution.evmHash,
          hashscan: record.execution.hashscanUrl,
        }
      : null,
    status: record.status,
    note: record.note ? truncate(record.note, 240) : null,
  });
}

export async function submitAudit(
  config: AgentConfig,
  identity: AgentIdentity,
  record: CycleRecord,
): Promise<AuditRef> {
  const client = hederaClient(config.network, config.accountId, config.privateKey);
  try {
    const message = fitHcsMessage((limits) => buildAuditMessage({ identity, record }, limits));
    const submission = await submitTopicMessage(client, identity.auditTopicId, message);
    return {
      topicId: submission.topicId,
      sequenceNumber: submission.sequenceNumber,
      transactionId: submission.transactionId,
      hashscanUrl: topicMessageUrl(config.network, submission.topicId, submission.sequenceNumber),
    };
  } finally {
    client.close();
  }
}

export type AuditCheck = {
  ok: boolean;
  sequenceNumber: string;
  cycleId: string | null;
  schema: string | null;
  error?: string;
};

export async function verifyAuditTrail(config: AgentConfig, identity: AgentIdentity, limit = 60): Promise<AuditCheck[]> {
  const messages = await readTopicMessages(config.network, identity.auditTopicId, limit);
  return messages.map((message) => {
    try {
      const parsed = JSON.parse(message.message) as { schema?: string; cycleId?: string };
      return {
        ok: parsed.schema === "halflife.sentinel.audit/v1",
        sequenceNumber: message.sequenceNumber,
        cycleId: parsed.cycleId ?? null,
        schema: parsed.schema ?? null,
      };
    } catch (error) {
      return {
        ok: false,
        sequenceNumber: message.sequenceNumber,
        cycleId: null,
        schema: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
}
