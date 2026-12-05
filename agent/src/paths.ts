import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { findRepoRoot } from "@halflife/core";

import type { AgentIdentity, AgentState, ContractDeployment } from "./types.ts";

export const repoRoot = findRepoRoot();

export function resolvePath(value: string): string {
  return isAbsolute(value) ? value : resolve(repoRoot, value);
}

export function agentDir(): string {
  const raw = process.env.AGENT_STATE_DIR?.trim() || join(".halflife", "agent");
  return resolvePath(raw);
}

export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(path: string, value: unknown): void {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

export function appendJsonl(path: string, value: unknown): void {
  ensureDir(dirname(path));
  appendFileSync(path, `${JSON.stringify(value)}\n`, "utf8");
}

export function readJsonl<T>(path: string, limit = 20): T[] {
  try {
    const lines = readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0);
    return lines.slice(-limit).map((line) => JSON.parse(line) as T);
  } catch {
    return [];
  }
}

export function statePath(): string {
  return join(agentDir(), "state.json");
}

export function decisionsPath(): string {
  return join(agentDir(), "decisions.jsonl");
}

export function identityPath(): string {
  return join(agentDir(), "identity.json");
}

export function contractPath(): string {
  return join(agentDir(), "contract.json");
}

export function loadIdentity(): AgentIdentity | null {
  if (!existsSync(identityPath())) return null;
  return readJson<AgentIdentity | null>(identityPath(), null);
}

export function saveIdentity(identity: AgentIdentity): void {
  writeJsonAtomic(identityPath(), identity);
}

export function loadDeployment(): ContractDeployment | null {
  const fromEnv = process.env.AGENT_MARKET_ADDRESS?.trim();
  const file = readJson<ContractDeployment | null>(contractPath(), null);
  if (fromEnv) {
    return (
      file ?? {
        address: fromEnv,
        contractId: process.env.AGENT_CONTRACT_ID?.trim() || "",
        txHash: "",
        deployedAt: new Date().toISOString(),
        chainId: Number(process.env.AGENT_CHAIN_ID ?? 296),
        network: process.env.HALFLIFE_NETWORK ?? "hedera:testnet",
      }
    );
  }
  return file;
}

export function saveDeployment(deployment: ContractDeployment): void {
  writeJsonAtomic(contractPath(), deployment);
}

export function emptyState(): AgentState {
  return {
    version: 1,
    cycles: 0,
    lastCycleAt: null,
    daily: { date: utcDay(), spentHbar: "0", dataSpendUsd: "0" },
    contract: loadDeployment(),
    markets: [],
    last: null,
  };
}

export function loadState(): AgentState {
  const state = readJson<AgentState>(statePath(), emptyState());
  return state;
}

export function saveState(state: AgentState): void {
  writeJsonAtomic(statePath(), state);
}

export function utcDay(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/** Reset the rolling daily counters when the UTC day changes. */
export function resetDaily(state: AgentState): AgentState {
  const today = utcDay();
  if (state.daily.date !== today) {
    state.daily = { date: today, spentHbar: "0", dataSpendUsd: "0" };
  }
  return state;
}
