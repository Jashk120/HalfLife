import { PrivateKey } from "@hiero-ledger/sdk";

import type { AgentConfig } from "./config.ts";
import { createTopic, fitHcsMessage, hederaClient, submitTopicMessage, topicMessageUrl, topicUrl, truncate } from "./hedera.ts";
import { deriveUaid, verifyUaid, type AgentIdentityInput } from "./hcs14.ts";
import { loadIdentity, saveIdentity } from "./paths.ts";
import type { AgentIdentity } from "./types.ts";

export const TRADER_SKILLS = [7, 9, 10, 16, 17, 33, 37];
export const RISK_SKILLS = [9, 10, 13, 14, 16, 33, 39];

export function identityInputs(
  network: "testnet" | "mainnet",
  accountId: string,
): { trader: AgentIdentityInput; riskOfficer: AgentIdentityInput } {
  const nativeId = `hedera:${network}:${accountId}`;
  return {
    trader: {
      registry: "halflife",
      name: "Halflife Sentinel Trader",
      version: "1.0.0",
      protocol: "hcs-10",
      nativeId,
      skills: TRADER_SKILLS,
    },
    riskOfficer: {
      registry: "halflife",
      name: "Halflife Sentinel Risk Officer",
      version: "1.0.0",
      protocol: "hcs-10",
      nativeId,
      skills: RISK_SKILLS,
    },
  };
}

function networkName(configured: string): "testnet" | "mainnet" {
  return configured.includes("mainnet") ? "mainnet" : "testnet";
}

function profileFor(
  config: AgentConfig,
  traderUaid: string,
  riskUaid: string,
  identityTopicId: string,
  auditTopicId: string,
  evmAddress: string,
): Record<string, unknown> {
  return {
    version: "1.0",
    type: 1,
    display_name: "Halflife Sentinel",
    uaid: traderUaid,
    account_id: config.accountId,
    evm_address: evmAddress,
    inboundTopicId: identityTopicId,
    outboundTopicId: auditTopicId,
    skills: TRADER_SKILLS,
    purpose: "Autonomous prediction-market trader that pays for its own market data over x402 on Hedera.",
    capabilities: {
      payments: ["x402:hedera-exact"],
      identity: ["hcs-14", "hcs-11", "erc-8004-compatible"],
      audit: ["hcs"],
      execution: ["hedera-evm"],
    },
    agents: {
      trader: traderUaid,
      risk_officer: riskUaid,
    },
  };
}

export type EnsuredIdentity = {
  identity: AgentIdentity;
  created: boolean;
  published: boolean;
};

/**
 * Create the identity + audit HCS topics (or reuse configured ids), derive the
 * two HCS-14 UAIDs, and publish the HCS-11 profile once.
 */
export async function ensureIdentity(config: AgentConfig, evmAddress: string): Promise<EnsuredIdentity> {
  const network = networkName(config.network);
  const inputs = identityInputs(network, config.accountId);
  const privateKey = PrivateKey.fromStringECDSA(
    config.privateKey.startsWith("0x") ? config.privateKey : `0x${config.privateKey}`,
  );
  const client = hederaClient(config.network, config.accountId, config.privateKey);
  const existing = loadIdentity();

  let identityTopicId = config.identityTopicId ?? existing?.identityTopicId ?? null;
  let auditTopicId = config.auditTopicId ?? existing?.auditTopicId ?? null;
  let created = false;

  if (!identityTopicId) {
    const topic = await createTopic(client, "halflife-sentinel/identity/v1", privateKey);
    identityTopicId = topic.topicId;
    created = true;
  }
  if (!auditTopicId) {
    const topic = await createTopic(client, "halflife-sentinel/audit/v1", privateKey);
    auditTopicId = topic.topicId;
    created = true;
  }

  const uid = `${identityTopicId}@${config.accountId}`;
  const trader = deriveUaid(inputs.trader, {
    uid,
    registry: inputs.trader.registry,
    proto: inputs.trader.protocol,
    nativeId: inputs.trader.nativeId,
  });
  const riskOfficer = deriveUaid(inputs.riskOfficer, {
    uid,
    registry: inputs.riskOfficer.registry,
    proto: inputs.riskOfficer.protocol,
    nativeId: inputs.riskOfficer.nativeId,
  });

  const profile = profileFor(config, trader.uaid, riskOfficer.uaid, identityTopicId, auditTopicId, evmAddress);
  const profileJson = JSON.stringify(profile);

  const sameIdentity =
    existing &&
    existing.identityTopicId === identityTopicId &&
    existing.auditTopicId === auditTopicId &&
    existing.trader.uaid === trader.uaid &&
    existing.riskOfficer.uaid === riskOfficer.uaid &&
    JSON.stringify(existing.profile) === profileJson;

  if (sameIdentity) {
    client.close();
    return { identity: existing, created: false, published: false };
  }

  let published = false;
  let sequence: string | null = existing?.profileSequenceNumber ?? null;
  if (!sameIdentity || created) {
    const message = fitHcsMessage(() =>
      JSON.stringify({
        ...profile,
        purpose: truncate(String(profile.purpose), 280),
      }),
    );
    const submission = await submitTopicMessage(client, identityTopicId, message);
    sequence = submission.sequenceNumber;
    published = true;
  }

  const identity: AgentIdentity = {
    version: 1,
    network: config.network,
    accountId: config.accountId,
    evmAddress,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    identityTopicId,
    auditTopicId,
    trader: { ...trader, input: inputs.trader },
    riskOfficer: { ...riskOfficer, input: inputs.riskOfficer },
    profile,
    profilePublishedAt: published ? new Date().toISOString() : existing?.profilePublishedAt ?? null,
    profileSequenceNumber: sequence,
  };
  saveIdentity(identity);
  client.close();
  return { identity, created, published };
}

export function verifyIdentity(identity: AgentIdentity): {
  ok: boolean;
  trader: boolean;
  riskOfficer: boolean;
} {
  return {
    trader: verifyUaid(identity.trader.uaid, identity.trader.input),
    riskOfficer: verifyUaid(identity.riskOfficer.uaid, identity.riskOfficer.input),
    ok: verifyUaid(identity.trader.uaid, identity.trader.input) && verifyUaid(identity.riskOfficer.uaid, identity.riskOfficer.input),
  };
}

export function identityLinks(identity: AgentIdentity): {
  identityTopic: string;
  auditTopic: string;
  profileMessage: string | null;
} {
  return {
    identityTopic: topicUrl(identity.network, identity.identityTopicId),
    auditTopic: topicUrl(identity.network, identity.auditTopicId),
    profileMessage: identity.profileSequenceNumber
      ? topicMessageUrl(identity.network, identity.identityTopicId, identity.profileSequenceNumber)
      : null,
  };
}
