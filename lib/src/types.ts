/** Core Halflife types shared by the app, MCP server, and scripts. */

export type Curve = {
  /** Fresh price, in atomic units of the settlement asset (6-dec for USD tokens). */
  p0: bigint;
  /** Minimum price, in atomic units. */
  floor: bigint;
  /** Age (seconds) at which a linear curve reaches the floor. */
  aMax: bigint;
  /** Halving period in seconds (halving mode only). */
  halfLife: bigint;
  /** False = linear decay, true = smooth halving. */
  halving: boolean;
};

export type DemandParams = {
  /** Access count at or below which the multiplier is exactly 1e18. */
  baseline: bigint;
  /** Per-access slope above baseline (1e18 fixed point). */
  k: bigint;
  /** Hard cap on the multiplier (1e18 fixed point). */
  maxMult: bigint;
};

export type DemandState = {
  /** 1e18-scaled EMA accumulator. */
  acc: bigint;
  /** Unix seconds of the last update; 0 means never. */
  updatedAt: number;
};

export type AssetInfo = {
  /** HTS token id (`0.0.x`) or `0.0.0` for HBAR. */
  id: string;
  symbol: string;
  decimals: number;
};

export type DatasetRecord = {
  id: string;
  slug: string;
  name: string;
  symbol: string;
  schema: string;
  source: string;
  feedUrl: string;
  /** Hedera account id receiving x402 payments for this dataset. */
  payee: string;
  /** Hedera account id allowed to post snapshots. */
  publisher: string;
  curve: Curve;
  demand: DemandParams;
  maxAge: number;
  active: boolean;
  createdAt: string;
};

export type SnapshotStatus = "FRESH" | "STALE";

export type SnapshotRecord = {
  id: string;
  datasetId: string;
  /** Payee frozen at post time (never caller-supplied at buy time). */
  seller: string;
  /** Internal, server-only payload handle. Never exposed unpaid. */
  payloadURI: string;
  /** keccak256 of the canonical payload bytes. */
  payloadHash: string;
  /** Source-chain block number (or 1 when the source has no block). */
  metaBlock: string;
  /** Source timestamp; age is measured from this. */
  observedAt: number;
  registeredAt: number;
  /** Freshness limit frozen at post time. */
  limit: number;
  /** Pricing basis frozen at post time. */
  curve: Curve;
  demand: DemandParams;
  status: SnapshotStatus;
};

export type LedgerEntry = {
  id: string;
  snapshotId: string;
  datasetId: string;
  /** Hedera account id that paid. */
  payer: string;
  /** Age in seconds at the quoted purchase time. */
  age: number;
  /** Amount in atomic units. */
  price: string;
  asset: string;
  network: string;
  /** x402 / Hedera transaction id. */
  transactionId: string;
  /** Unix seconds of the quote used for this payment. */
  quoteAt: number;
  createdAt: string;
  payloadHash: string;
};

export type StoreData = {
  version: 1;
  datasets: DatasetRecord[];
  snapshots: SnapshotRecord[];
  demand: Record<string, DemandState>;
  ledger: LedgerEntry[];
  counters: {
    dataset: number;
    snapshot: number;
    ledger: number;
  };
};

/** Public quote returned by GET /api/quote/:snapshotId. */
export type Quote = {
  ok: true;
  snapshotId: string;
  datasetId: string;
  feed: string;
  name: string;
  ageSeconds: number;
  quoteAt: number;
  expiresAt: number;
  priceAtomic: string;
  priceUsd: string;
  asset: AssetInfo;
  network: string;
  payTo: string;
  facilitator: string;
  feePayer: string | null;
  payUrl: string;
  fresh: boolean;
  maxAge: number;
  observedAt: number;
  payloadHash: string;
  quoteId: string;
};

/** Normalized x402 payment requirement (subset of the 402 challenge `accepts[]`). */
export type PaymentChallenge = {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
};

/** A settled x402 purchase receipt. */
export type PurchaseReceipt = {
  success: boolean;
  transactionId: string;
  network: string;
  payer: string | null;
  amount: string;
  asset: string;
  payTo: string;
  hashscanUrl: string | null;
  mirrorNodeUrl: string | null;
};

export type SnapshotView = SnapshotRecord & {
  age: number;
  price: bigint;
  fresh: boolean;
  /** Time-decayed demand count used for this price. */
  demandCount: bigint;
};

export type DatasetView = DatasetRecord & {
  snapshots: SnapshotView[];
  freshCount: number;
  bestPrice: bigint | null;
  effectiveDemand: bigint;
};
