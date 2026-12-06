import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { AssetInfo } from "./types.ts";

/**
 * Walk up from `start` until we find the workspace root.
 * A workspace root is the directory with .git or a package.json that declares
 * `workspaces` — not a nested app package.json.
 */
export function findRepoRoot(start = process.cwd()): string {
  let current = resolve(/* turbopackIgnore: true */ start);
  for (let i = 0; i < 10; i++) {
    if (existsSync(/* turbopackIgnore: true */ join(current, ".git"))) return current;
    const packagePath = join(/* turbopackIgnore: true */ current, "package.json");
    if (existsSync(/* turbopackIgnore: true */ packagePath)) {
      try {
        const pkg = JSON.parse(readFileSync(/* turbopackIgnore: true */ packagePath, "utf8")) as { workspaces?: unknown };
        if (pkg.workspaces) return current;
      } catch {
        // Ignore malformed package.json and keep walking up.
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolve(/* turbopackIgnore: true */ start);
}

/**
 * Load the repo-level .env.local (and .env) into process.env.
 * Idempotent and safe to call from Next server routes and scripts.
 */
export function loadHalflifeEnv(): void {
  const root = findRepoRoot();
  for (const name of [".env.local", ".env"]) {
    const path = join(/* turbopackIgnore: true */ root, name);
    if (!existsSync(/* turbopackIgnore: true */ path)) continue;
    try {
      process.loadEnvFile(path);
    } catch {
      // A malformed file should surface via the config validation below, not here.
    }
  }
}

export type HalflifeConfig = {
  network: string;
  facilitatorUrl: string;
  publicBaseUrl: string;
  asset: AssetInfo;
  buyer: { accountId: string; privateKey: string } | null;
  seller: { accountId: string; privateKey: string } | null;
  quoteTtlSeconds: number;
  quoteFutureSkewSeconds: number;
  demandEnabled: boolean;
  dataDir: string;
  /** MongoDB Atlas URI. When set, the market store uses Mongo instead of the local JSON file. */
  mongoUri?: string | null;
  /** MongoDB database name (default `halflife`). */
  mongoDb?: string;
  allowedDatasets: Set<string>;
  maxBuyAtomic: bigint;
  hourlyBudgetAtomic: bigint;
  hbarUsd: number;
};

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required (copy .env.example to .env.local)`);
  return value;
}

function readWallet(accountVar: string, keyVar: string): { accountId: string; privateKey: string } | null {
  const accountId = process.env[accountVar]?.trim();
  const privateKey = process.env[keyVar]?.trim();
  if (!accountId || !privateKey) return null;
  return { accountId, privateKey };
}

export function requireBuyer(config: HalflifeConfig): { accountId: string; privateKey: string } {
  if (!config.buyer) throw new Error("HALFLIFE_BUYER_ACCOUNT_ID and HALFLIFE_BUYER_PRIVATE_KEY are required");
  return config.buyer;
}

export function requireSeller(config: HalflifeConfig): { accountId: string; privateKey: string } {
  if (!config.seller) throw new Error("HALFLIFE_SELLER_ACCOUNT_ID and HALFLIFE_SELLER_PRIVATE_KEY are required");
  return config.seller;
}

function optionalNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function assetDecimals(id: string): number {
  if (id === "0.0.0") return 8;
  return optionalNumber("HALFLIFE_ASSET_DECIMALS", 6);
}

function toAtomicUsd(usd: number, asset: AssetInfo): bigint {
  if (asset.id === "0.0.0") {
    const hbarUsd = optionalNumber("HALFLIFE_HBAR_USD", 0.2);
    const hbar = usd / Math.max(hbarUsd, 1e-9);
    return BigInt(Math.round(hbar * 10 ** asset.decimals));
  }
  return BigInt(Math.round(usd * 10 ** asset.decimals));
}

/** Read and validate the full runtime config. Throws with an actionable message. */
export function readConfig(): HalflifeConfig {
  loadHalflifeEnv();
  const assetId = required("HALFLIFE_ASSET_ID");
  const asset: AssetInfo = {
    id: assetId,
    symbol: process.env.HALFLIFE_ASSET_SYMBOL?.trim() || (assetId === "0.0.0" ? "HBAR" : "USDC"),
    decimals: assetDecimals(assetId),
  };
  const network = process.env.HALFLIFE_NETWORK?.trim() || "hedera:testnet";
  const allowed = (process.env.HALFLIFE_ALLOWED_DATASETS ?? "1,2,3")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  return {
    network,
    facilitatorUrl: process.env.HALFLIFE_FACILITATOR_URL?.trim() || "https://x402.org/facilitator",
    publicBaseUrl: (process.env.HALFLIFE_PUBLIC_BASE_URL?.trim() || "http://localhost:3000").replace(/\/$/, ""),
    asset,
    buyer: readWallet("HALFLIFE_BUYER_ACCOUNT_ID", "HALFLIFE_BUYER_PRIVATE_KEY"),
    seller: readWallet("HALFLIFE_SELLER_ACCOUNT_ID", "HALFLIFE_SELLER_PRIVATE_KEY"),
    quoteTtlSeconds: optionalNumber("HALFLIFE_QUOTE_TTL_SECONDS", 300),
    quoteFutureSkewSeconds: optionalNumber("HALFLIFE_QUOTE_FUTURE_SKEW_SECONDS", 5),
    demandEnabled: (process.env.HALFLIFE_DEMAND_ENABLED ?? "false").toLowerCase() === "true",
    dataDir: process.env.HALFLIFE_DATA_DIR?.trim() || join(findRepoRoot(), ".halflife"),
    mongoUri: process.env.MONGODB_URI?.trim() || null,
    mongoDb: process.env.MONGODB_DB?.trim() || "halflife",
    allowedDatasets: new Set(allowed),
    maxBuyAtomic: toAtomicUsd(optionalNumber("HALFLIFE_MAX_BUY_USD", 5), asset),
    hourlyBudgetAtomic: toAtomicUsd(optionalNumber("HALFLIFE_HOURLY_BUDGET_USD", 50), asset),
    hbarUsd: optionalNumber("HALFLIFE_HBAR_USD", 0.2),
  };
}

/** Non-throwing config read for UI/health surfaces that must render without keys. */
export function tryReadConfig(): HalflifeConfig | null {
  try {
    return readConfig();
  } catch {
    return null;
  }
}
