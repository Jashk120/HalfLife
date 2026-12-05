import {
  AccountId,
  Client,
  PrivateKey,
  TopicCreateTransaction,
  TopicId,
  TopicMessageSubmitTransaction,
} from "@hiero-ledger/sdk";

import { mirrorNodeUrl } from "@halflife/core";

export type HederaNetwork = "testnet" | "mainnet";

export function hederaNetwork(configured: string): HederaNetwork {
  return configured.includes("mainnet") ? "mainnet" : "testnet";
}

function normalizedKey(privateKey: string): string {
  return privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`;
}

export function hederaClient(network: string, accountId: string, privateKey: string): Client {
  const key = PrivateKey.fromStringECDSA(normalizedKey(privateKey));
  const client = hederaNetwork(network) === "mainnet" ? Client.forMainnet() : Client.forTestnet();
  client.setOperator(AccountId.fromString(accountId), key);
  return client;
}

/** Create a topic and return its id. The submit key, when provided, makes the log append-only for others. */
export async function createTopic(
  client: Client,
  memo: string,
  submitKey?: PrivateKey,
): Promise<{ topicId: string; transactionId: string }> {
  const transaction = new TopicCreateTransaction().setTopicMemo(memo);
  if (submitKey) transaction.setSubmitKey(submitKey);
  const response = await transaction.execute(client);
  const receipt = await response.getReceipt(client);
  if (!receipt.topicId) throw new Error("topic creation returned no topic id");
  return { topicId: receipt.topicId.toString(), transactionId: response.transactionId.toString() };
}

export type TopicSubmission = {
  topicId: string;
  sequenceNumber: string;
  transactionId: string;
};

export async function submitTopicMessage(
  client: Client,
  topicId: string,
  message: string,
): Promise<TopicSubmission> {
  const response = await new TopicMessageSubmitTransaction()
    .setTopicId(TopicId.fromString(topicId))
    .setMessage(message)
    .execute(client);
  const receipt = await response.getReceipt(client);
  return {
    topicId,
    sequenceNumber: receipt.topicSequenceNumber?.toString() ?? "0",
    transactionId: response.transactionId.toString(),
  };
}

export type MirrorTopicMessage = {
  sequenceNumber: string;
  consensusTimestamp: string;
  message: string;
};

export async function readTopicMessages(
  network: string,
  topicId: string,
  limit = 25,
): Promise<MirrorTopicMessage[]> {
  const base = mirrorNodeUrl(`hedera:${hederaNetwork(network)}`);
  const response = await fetch(`${base}/api/v1/topics/${topicId}/messages?limit=${limit}&order=desc`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`mirror node topic read failed: HTTP ${response.status}`);
  const body = (await response.json()) as {
    messages?: Array<{ sequence_number: number; consensus_timestamp: string; message: string }>;
  };
  return (body.messages ?? []).map((entry) => ({
    sequenceNumber: String(entry.sequence_number),
    consensusTimestamp: entry.consensus_timestamp,
    message: Buffer.from(entry.message, "base64").toString("utf8"),
  }));
}

export function topicUrl(network: string, topicId: string): string {
  return `https://hashscan.io/${hederaNetwork(network)}/topic/${topicId}`;
}

export function topicMessageUrl(network: string, topicId: string, sequenceNumber: string): string {
  return `https://hashscan.io/${hederaNetwork(network)}/topic/${topicId}?p=${sequenceNumber}`;
}

/**
 * Keep a message inside the HCS chunk budget without silently cutting JSON.
 * The caller passes a callback that rebuilds the object after truncation.
 */
export function fitHcsMessage(build: (limits: { reasoningChars: number; listItems: number }) => string): string {
  let reasoningChars = 1400;
  let listItems = 8;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const message = build({ reasoningChars, listItems });
    if (Buffer.byteLength(message, "utf8") <= 8_000) return message;
    reasoningChars = Math.max(160, Math.floor(reasoningChars * 0.6));
    listItems = Math.max(2, Math.floor(listItems * 0.6));
  }
  return build({ reasoningChars: 120, listItems: 2 });
}

export function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}
