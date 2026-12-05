import { loadHalflifeEnv, readConfig, type HalflifeConfig } from "@halflife/core";

import { agentDir, loadDeployment, resolvePath } from "./paths.ts";

loadHalflifeEnv();

function readNumber(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function readBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  return raw === "true" || raw === "1" || raw === "yes";
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export type AgentGuardrails = {
  maxStakeHbar: number;
  dailyBudgetHbar: number;
  maxDataUsdPerSnapshot: number;
  maxDataUsdPerCycle: number;
  minConfidence: number;
  minEdgeBps: number;
  maxDataAgeSeconds: number;
  approvalThresholdHbar: number;
  autoApprove: boolean;
  requireFreshData: boolean;
  killSwitchFile: string;
  allowedDatasets: string[];
};

export type LlmConfig = {
  enabled: boolean;
  model: string;
  agent: string;
  timeoutMs: number;
};

export type AgentConfig = {
  network: string;
  chainId: number;
  rpcUrl: string;
  appBaseUrl: string;
  accountId: string;
  privateKey: string;
  stateDir: string;
  marketAddress: `0x${string}` | null;
  contractId: string | null;
  auditTopicId: string | null;
  identityTopicId: string | null;
  questionOverride: string | null;
  marketHours: number;
  guardrails: AgentGuardrails;
  llm: LlmConfig;
  halflife: HalflifeConfig;
};

export function readAgentConfig(): AgentConfig {
  const halflife = readConfig();
  const network = process.env.AGENT_NETWORK?.trim() || halflife.network;
  const chainId = readNumber("AGENT_CHAIN_ID", network.includes("mainnet") ? 295 : 296);
  const accountId =
    process.env.AGENT_ACCOUNT_ID?.trim() ||
    halflife.buyer?.accountId ||
    required("AGENT_ACCOUNT_ID");
  const privateKey =
    process.env.AGENT_PRIVATE_KEY?.trim() ||
    halflife.buyer?.privateKey ||
    required("AGENT_PRIVATE_KEY");

  const deployment = loadDeployment();
  const envMarket = process.env.AGENT_MARKET_ADDRESS?.trim();
  const marketAddress = (envMarket || deployment?.address || null) as `0x${string}` | null;

  const allowedDatasets = (process.env.AGENT_DATASETS ?? "1,3,4")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  return {
    network,
    chainId,
    rpcUrl:
      process.env.AGENT_RPC_URL?.trim() ||
      (chainId === 295 ? "https://mainnet.hashio.io/api" : "https://testnet.hashio.io/api"),
    appBaseUrl: (process.env.AGENT_APP_BASE_URL?.trim() || halflife.publicBaseUrl).replace(/\/$/, ""),
    accountId,
    privateKey,
    stateDir: agentDir(),
    marketAddress,
    contractId: process.env.AGENT_CONTRACT_ID?.trim() || deployment?.contractId || null,
    auditTopicId: process.env.AGENT_AUDIT_TOPIC_ID?.trim() || null,
    identityTopicId: process.env.AGENT_IDENTITY_TOPIC_ID?.trim() || null,
    questionOverride: process.env.AGENT_QUESTION?.trim() || null,
    marketHours: readNumber("AGENT_MARKET_HOURS", 1),
    guardrails: {
      maxStakeHbar: readNumber("AGENT_MAX_STAKE_HBAR", 2),
      dailyBudgetHbar: readNumber("AGENT_DAILY_BUDGET_HBAR", 8),
      maxDataUsdPerSnapshot: readNumber("AGENT_MAX_DATA_USD", 6),
      maxDataUsdPerCycle: readNumber("AGENT_MAX_DATA_SPEND_USD", 12),
      minConfidence: readNumber("AGENT_MIN_CONFIDENCE", 0.6),
      minEdgeBps: readNumber("AGENT_MIN_EDGE_BPS", 400),
      maxDataAgeSeconds: readNumber("AGENT_MAX_DATA_AGE_SECONDS", 900),
      approvalThresholdHbar: readNumber("AGENT_APPROVAL_THRESHOLD_HBAR", 1.5),
      autoApprove: readBool("AGENT_AUTO_APPROVE", false),
      requireFreshData: readBool("AGENT_REQUIRE_FRESH_DATA", true),
      killSwitchFile: resolvePath(process.env.AGENT_KILL_SWITCH_FILE?.trim() || ".halflife/agent/STOP"),
      allowedDatasets,
    },
    llm: {
      enabled: readBool("AGENT_LLM_ENABLED", true),
      model: process.env.AGENT_LLM_MODEL?.trim() || process.env.OPENCODE_MODEL?.trim() || "opencode-go/deepseek-v4.1-flash",
      agent: process.env.AGENT_LLM_AGENT?.trim() || process.env.OPENCODE_AGENT?.trim() || "general",
      timeoutMs: readNumber("AGENT_LLM_TIMEOUT_MS", 180_000),
    },
    halflife,
  };
}

export type CycleOptions = {
  useLlm: boolean;
  approve: boolean;
  forceStakeHbar?: number;
  marketId?: string;
  question?: string;
};

export function defaultsForCycle(config: AgentConfig): CycleOptions {
  return {
    useLlm: config.llm.enabled,
    approve: false,
  };
}
