import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  fetchFacilitatorSupport,
  facilitatorFeePayer,
  fetchMirrorAccount,
  hashscanBaseUrl,
  isTestnet,
  mirrorNodeUrl,
  tokenBalance,
  type FacilitatorSupport,
  type MirrorAccount,
} from "../hedera.ts";
import { readConfig, requireSeller, type HalflifeConfig } from "../env.ts";
import {
  demandOf,
  formatAmount,
  price as computePrice,
  recordAccess,
  validateParams,
  type Curve,
  type DemandParams,
  type DemandState,
} from "../price.ts";
import type {
  DatasetRecord,
  LedgerEntry,
  Quote,
  SnapshotRecord,
  SnapshotView,
  StoreData,
} from "../types.ts";
import { HalflifeError, errorMessage } from "./errors.ts";
import { mongoCollection } from "./mongo.ts";
import {
  arbClient,
  buildArbGasPayload,
  buildChainlinkPayload,
  canonicalJson,
  fetchArbGas,
  fetchFeed,
  hashCanonical,
  isoOf,
  readChainlinkRound,
} from "./feeds.ts";

const STORE_VERSION = 1 as const;
const QUOTE_BUCKET_SECONDS = 300;

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

// ---------------------------------------------------------------------------
// Serialization (bigint <-> string)
// ---------------------------------------------------------------------------

type JsonCurve = { p0: string; floor: string; aMax: string; halfLife: string; halving: boolean };
type JsonDemand = { baseline: string; k: string; maxMult: string };

function curveToJson(curve: Curve): JsonCurve {
  return {
    p0: curve.p0.toString(),
    floor: curve.floor.toString(),
    aMax: curve.aMax.toString(),
    halfLife: curve.halfLife.toString(),
    halving: curve.halving,
  };
}

function curveFromJson(curve: JsonCurve): Curve {
  return {
    p0: BigInt(curve.p0),
    floor: BigInt(curve.floor),
    aMax: BigInt(curve.aMax),
    halfLife: BigInt(curve.halfLife),
    halving: Boolean(curve.halving),
  };
}

function demandToJson(demand: DemandParams): JsonDemand {
  return {
    baseline: demand.baseline.toString(),
    k: demand.k.toString(),
    maxMult: demand.maxMult.toString(),
  };
}

function demandFromJson(demand: JsonDemand): DemandParams {
  return {
    baseline: BigInt(demand.baseline),
    k: BigInt(demand.k),
    maxMult: BigInt(demand.maxMult),
  };
}

type JsonStore = {
  version: 1;
  datasets: Array<Omit<DatasetRecord, "curve" | "demand"> & { curve: JsonCurve; demand: JsonDemand }>;
  snapshots: Array<Omit<SnapshotRecord, "curve" | "demand"> & { curve: JsonCurve; demand: JsonDemand }>;
  demand: Record<string, { acc: string; updatedAt: number }>;
  ledger: LedgerEntry[];
  counters: StoreData["counters"];
};

function toJsonStore(data: StoreData): JsonStore {
  return {
    version: STORE_VERSION,
    datasets: data.datasets.map((dataset) => ({
      ...dataset,
      curve: curveToJson(dataset.curve),
      demand: demandToJson(dataset.demand),
    })),
    snapshots: data.snapshots.map((snapshot) => ({
      ...snapshot,
      curve: curveToJson(snapshot.curve),
      demand: demandToJson(snapshot.demand),
    })),
    demand: Object.fromEntries(
      Object.entries(data.demand).map(([key, value]) => [key, { acc: value.acc.toString(), updatedAt: value.updatedAt }]),
    ),
    ledger: data.ledger,
    counters: data.counters,
  };
}

function fromJsonStore(json: JsonStore): StoreData {
  return {
    version: STORE_VERSION,
    datasets: (json.datasets ?? []).map((dataset) => ({
      ...dataset,
      curve: curveFromJson(dataset.curve),
      demand: demandFromJson(dataset.demand),
    })),
    snapshots: (json.snapshots ?? []).map((snapshot) => ({
      ...snapshot,
      curve: curveFromJson(snapshot.curve),
      demand: demandFromJson(snapshot.demand),
    })),
    demand: Object.fromEntries(
      Object.entries(json.demand ?? {}).map(([key, value]) => [
        key,
        { acc: BigInt(value.acc), updatedAt: Number(value.updatedAt) } satisfies DemandState,
      ]),
    ),
    ledger: json.ledger ?? [],
    counters: json.counters ?? { dataset: 0, snapshot: 0, ledger: 0 },
  };
}

function emptyStore(): StoreData {
  return {
    version: STORE_VERSION,
    datasets: [],
    snapshots: [],
    demand: {},
    ledger: [],
    counters: { dataset: 0, snapshot: 0, ledger: 0 },
  };
}

// ---------------------------------------------------------------------------
// File I/O + in-process mutex
// ---------------------------------------------------------------------------

let writeQueue: Promise<unknown> = Promise.resolve();

function withLock<T>(fn: () => Promise<T> | T): Promise<T> {
  const run = writeQueue.then(fn, fn);
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function dataDir(config: HalflifeConfig): string {
  const dir = config.dataDir;
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(dir, "snapshots"), { recursive: true });
  return dir;
}

function storePath(config: HalflifeConfig): string {
  return join(dataDir(config), "store.json");
}

function snapshotPath(config: HalflifeConfig, id: string): string {
  return join(dataDir(config), "snapshots", `${id}.json`);
}

function readFileStore(config: HalflifeConfig): StoreData {
  const path = storePath(config);
  if (!existsSync(path)) return emptyStore();
  try {
    const json = JSON.parse(readFileSync(path, "utf8")) as JsonStore;
    return fromJsonStore(json);
  } catch (error) {
    throw new HalflifeError(500, "STORE_UNREADABLE", `cannot read ${path}: ${errorMessage(error)}`);
  }
}

function writeFileStore(config: HalflifeConfig, store: StoreData): void {
  const path = storePath(config);
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(toJsonStore(store), null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

type MongoStoreDoc = JsonStore & { _id: string; rev: number };
type MongoPayloadDoc = { _id: string; canonical: string; createdAt: number };

const STORE_ID = "main";

function mongoDbName(config: HalflifeConfig): string {
  return config.mongoDb ?? "halflife";
}

async function readStore(config: HalflifeConfig): Promise<StoreData> {
  if (!config.mongoUri) return readFileStore(config);
  const collection = await mongoCollection<MongoStoreDoc>(config.mongoUri, mongoDbName(config), "store");
  const doc = await collection.findOne({ _id: STORE_ID });
  return doc ? fromJsonStore(doc) : emptyStore();
}

function isDuplicateKey(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === 11000;
}

async function mutateMongo<T>(config: HalflifeConfig, fn: (store: StoreData) => T | Promise<T>): Promise<T> {
  const collection = await mongoCollection<MongoStoreDoc>(config.mongoUri!, mongoDbName(config), "store");
  for (let attempt = 0; attempt < 5; attempt++) {
    const doc = await collection.findOne({ _id: STORE_ID });
    const store = doc ? fromJsonStore(doc) : emptyStore();
    const result = await fn(store);
    const next: MongoStoreDoc = { ...toJsonStore(store), _id: STORE_ID, rev: (doc?.rev ?? 0) + 1 };
    if (!doc) {
      try {
        await collection.insertOne(next);
        return result;
      } catch (error) {
        if (isDuplicateKey(error)) continue;
        throw error;
      }
    }
    const update = await collection.replaceOne({ _id: STORE_ID, rev: doc.rev }, next);
    if (update.matchedCount === 1) return result;
  }
  throw new HalflifeError(503, "STORE_BUSY", "could not commit the store update after 5 attempts");
}

function mutate<T>(config: HalflifeConfig, fn: (store: StoreData) => T | Promise<T>): Promise<T> {
  return withLock(async () => {
    if (config.mongoUri) return mutateMongo(config, fn);
    const store = readFileStore(config);
    const result = await fn(store);
    writeFileStore(config, store);
    return result;
  });
}

// ---------------------------------------------------------------------------
// Seeding
// ---------------------------------------------------------------------------

const DEMAND_OFF: DemandParams = { baseline: 0n, k: 0n, maxMult: 10n ** 18n };

function demandParams(config: HalflifeConfig): DemandParams {
  if (!config.demandEnabled) return DEMAND_OFF;
  return { baseline: 10n, k: 50_000_000_000_000_000n, maxMult: 2n * 10n ** 18n };
}

export function seedDatasets(config: HalflifeConfig): DatasetRecord[] {
  const seller = config.seller ?? config.buyer;
  if (!seller) throw new Error("set HALFLIFE_SELLER_ACCOUNT_ID/PRIVATE_KEY (or buyer) before seeding");
  const demand = demandParams(config);
  const at = new Date().toISOString();
  const base = {
    payee: seller.accountId,
    publisher: seller.accountId,
    demand,
    active: true,
    createdAt: at,
  };
  return [
    {
      ...base,
      id: "1",
      slug: "eth-usd-spot",
      name: "ETH/USD Spot",
      symbol: "ETHUSD",
      schema: "chainlink.eth-usd.v1",
      source: "chainlink",
      feedUrl: "",
      curve: { p0: 2_000_000n, floor: 200_000n, aMax: 86_400n, halfLife: 3_600n, halving: false },
      maxAge: 3_600,
    },
    {
      ...base,
      id: "2",
      slug: "arb-gas-oracle",
      name: "Arbitrum Gas Oracle",
      symbol: "ARBGAS",
      schema: "arbitrum.gas.v1",
      source: "arbgas",
      feedUrl: "",
      curve: { p0: 1_500_000n, floor: 50_000n, aMax: 3_600n, halfLife: 600n, halving: true },
      maxAge: 1_800,
    },
    {
      ...base,
      id: "3",
      slug: "polymarket-odds",
      name: "Polymarket Top Odds",
      symbol: "POLY",
      schema: "polymarket.market.v1",
      source: "polymarket",
      feedUrl: "",
      curve: { p0: 5_000_000n, floor: 250_000n, aMax: 1_800n, halfLife: 300n, halving: false },
      maxAge: 900,
    },
    {
      ...base,
      id: "4",
      slug: "hbar-usd-spot",
      name: "HBAR/USD Spot",
      symbol: "HBARUSD",
      schema: "coingecko.hbar-usd.v1",
      source: "coingecko",
      feedUrl: "",
      curve: { p0: 1_000_000n, floor: 100_000n, aMax: 1_800n, halfLife: 300n, halving: false },
      maxAge: 600,
    },
  ];
}

/** Seed the four demo feeds once. Idempotent. */
export async function ensureSeeded(config = readConfig()): Promise<DatasetRecord[]> {
  return mutate(config, (store) => {
    if (store.datasets.length > 0) return store.datasets;
    const datasets = seedDatasets(config);
    store.datasets = datasets;
    store.counters.dataset = datasets.length;
    return datasets;
  });
}

// ---------------------------------------------------------------------------
// Datasets
// ---------------------------------------------------------------------------

export function listDatasets(config = readConfig()): Promise<DatasetRecord[]> {
  return withLock(async () => (await readStore(config)).datasets);
}

export function getDataset(id: string, config = readConfig()): Promise<DatasetRecord> {
  return withLock(async () => {
    const dataset = (await readStore(config)).datasets.find((entry) => entry.id === id);
    if (!dataset) throw new HalflifeError(404, "DATASET_NOT_FOUND", `dataset ${id} not found`);
    return dataset;
  });
}

export type RegisterDatasetInput = {
  name: string;
  symbol: string;
  schema?: string;
  source?: string;
  feedUrl: string;
  curve: Curve;
  demand?: DemandParams;
  maxAge: number;
  payee?: string;
  publisher?: string;
  active?: boolean;
};

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

export async function registerDataset(input: RegisterDatasetInput, config = readConfig()): Promise<DatasetRecord> {
  const seller = config.seller ?? config.buyer;
  const payee = input.payee ?? seller?.accountId;
  const publisher = input.publisher ?? seller?.accountId;
  if (!payee || !publisher) throw new HalflifeError(503, "NO_SELLER", "seller account is not configured");
  if (input.maxAge <= 0) throw new HalflifeError(400, "BAD_MAX_AGE", "maxAge must be positive");
  const demand = input.demand ?? demandParams(config);
  validateParams(input.curve, demand);

  return mutate(config, (store) => {
    const slug = slugify(`${input.symbol}-${input.name}`) || `dataset-${store.counters.dataset + 1}`;
    if (store.datasets.some((dataset) => dataset.slug === slug)) {
      throw new HalflifeError(409, "DATASET_EXISTS", `dataset ${slug} already exists`);
    }
    const id = String(++store.counters.dataset);
    const dataset: DatasetRecord = {
      id,
      slug,
      name: input.name,
      symbol: input.symbol,
      schema: input.schema ?? `${slug}.v1`,
      source: input.source ?? (input.feedUrl.includes("finance.yahoo.com") ? "yahoo" : "http"),
      feedUrl: input.feedUrl,
      payee,
      publisher,
      curve: input.curve,
      demand,
      maxAge: Math.trunc(input.maxAge),
      active: input.active ?? true,
      createdAt: new Date().toISOString(),
    };
    store.datasets.push(dataset);
    return dataset;
  });
}

export async function setDatasetActive(id: string, active: boolean, config = readConfig()): Promise<DatasetRecord> {
  return mutate(config, (store) => {
    const dataset = store.datasets.find((entry) => entry.id === id);
    if (!dataset) throw new HalflifeError(404, "DATASET_NOT_FOUND", `dataset ${id} not found`);
    dataset.active = active;
    return dataset;
  });
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

export type PostSnapshotInput = {
  datasetId: string;
  canonical: string;
  metaBlock: bigint | string;
  observedAt: number;
  publisher?: string;
  force?: boolean;
};

export type PostSnapshotResult = {
  posted: boolean;
  snapshot?: SnapshotRecord;
  reason?: string;
  payloadHash: string;
};

export async function postSnapshot(input: PostSnapshotInput, config = readConfig()): Promise<PostSnapshotResult> {
  const dataset = await getDataset(input.datasetId, config);
  if (!dataset.active) throw new HalflifeError(409, "DATASET_INACTIVE", `dataset ${dataset.id} is inactive`);
  if (input.publisher && input.publisher !== dataset.publisher && input.publisher !== dataset.payee) {
    throw new HalflifeError(403, "NOT_PUBLISHER", `${input.publisher} is not the publisher of dataset ${dataset.id}`);
  }
  const metaBlock = BigInt(input.metaBlock);
  if (metaBlock <= 0n) throw new HalflifeError(400, "BAD_META_BLOCK", "metaBlock must be non-zero");
  const observedAt = Math.trunc(input.observedAt);
  if (!Number.isFinite(observedAt) || observedAt <= 0) throw new HalflifeError(400, "BAD_OBSERVED_AT", "observedAt is invalid");
  if (observedAt > nowSec() + config.quoteFutureSkewSeconds) {
    throw new HalflifeError(400, "OBSERVED_IN_FUTURE", `observedAt ${observedAt} is in the future`);
  }

  // Validate that the canonical bytes are JSON and match their stored form.
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.canonical) as unknown;
  } catch {
    throw new HalflifeError(400, "BAD_PAYLOAD", "payload is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null) throw new HalflifeError(400, "BAD_PAYLOAD", "payload must be an object");
  const payloadHash = hashCanonical(input.canonical);

  const result = await mutate(config, (store) => {
    const latest = [...store.snapshots].reverse().find((entry) => entry.datasetId === dataset.id);
    if (latest && latest.payloadHash.toLowerCase() === payloadHash.toLowerCase() && !input.force) {
      return { posted: false, reason: "source unchanged", payloadHash };
    }
    const id = String(++store.counters.snapshot);
    const snapshot: SnapshotRecord = {
      id,
      datasetId: dataset.id,
      seller: dataset.payee,
      payloadURI: `halflife://snapshot/${id}`,
      payloadHash,
      metaBlock: metaBlock.toString(),
      observedAt,
      registeredAt: nowSec(),
      limit: dataset.maxAge,
      curve: dataset.curve,
      demand: dataset.demand,
      status: "FRESH",
    };
    store.snapshots.push(snapshot);
    return { posted: true, snapshot, payloadHash };
  });

  if (result.posted && "snapshot" in result && result.snapshot) {
    if (config.mongoUri) {
      const payloads = await mongoCollection<MongoPayloadDoc>(config.mongoUri, mongoDbName(config), "payloads");
      await payloads.replaceOne(
        { _id: result.snapshot.id },
        { canonical: input.canonical, createdAt: nowSec() },
        { upsert: true },
      );
    } else {
      writeFileSync(snapshotPath(config, result.snapshot.id), input.canonical, "utf8");
    }
  }
  return result;
}

export async function readPayload(
  id: string,
  config = readConfig(),
): Promise<{ snapshot: SnapshotRecord; canonical: string; payload: unknown }> {
  const snapshot = await getSnapshot(id, config);
  if (config.mongoUri) {
    const payloads = await mongoCollection<MongoPayloadDoc>(config.mongoUri, mongoDbName(config), "payloads");
    const doc = await payloads.findOne({ _id: id });
    if (!doc) throw new HalflifeError(410, "PAYLOAD_GONE", `payload for snapshot ${id} is missing`);
    return { snapshot, canonical: doc.canonical, payload: JSON.parse(doc.canonical) as unknown };
  }
  const path = snapshotPath(config, id);
  if (!existsSync(path)) throw new HalflifeError(410, "PAYLOAD_GONE", `payload for snapshot ${id} is missing`);
  const canonical = readFileSync(path, "utf8");
  return { snapshot, canonical, payload: JSON.parse(canonical) as unknown };
}

export function getSnapshot(id: string, config = readConfig()): Promise<SnapshotRecord> {
  return withLock(async () => {
    const snapshot = (await readStore(config)).snapshots.find((entry) => entry.id === id);
    if (!snapshot) throw new HalflifeError(404, "SNAPSHOT_NOT_FOUND", `snapshot ${id} not found`);
    return snapshot;
  });
}

export function listSnapshots(
  opts: { datasetId?: string; onlyFresh?: boolean; at?: number; limit?: number } = {},
  config = readConfig(),
): Promise<SnapshotView[]> {
  return withLock(async () => {
    const store = await readStore(config);
    const at = opts.at ?? nowSec();
    return viewsFor(store, config, at)
      .filter((view) => (opts.datasetId ? view.datasetId === opts.datasetId : true))
      .filter((view) => (opts.onlyFresh ? view.fresh : true))
      .sort((a, b) => Number(b.id) - Number(a.id))
      .slice(0, opts.limit ?? 100);
  });
}

function viewsFor(store: StoreData, config: HalflifeConfig, at: number): SnapshotView[] {
  const datasets = new Map(store.datasets.map((dataset) => [dataset.id, dataset]));
  return store.snapshots.map((snapshot) => {
    const dataset = datasets.get(snapshot.datasetId);
    const age = Math.max(0, at - snapshot.observedAt);
    const liveDemand = config.demandEnabled ? demandOf(store.demand[snapshot.datasetId], at) : 0n;
    const value = computePrice(snapshot.curve, snapshot.demand, BigInt(age), liveDemand);
    return {
      ...snapshot,
      age,
      price: value,
      demandCount: liveDemand,
      fresh: Boolean(dataset?.active) && snapshot.status === "FRESH" && age <= snapshot.limit,
    };
  });
}

// ---------------------------------------------------------------------------
// Market state
// ---------------------------------------------------------------------------

export type MarketSnapshot = {
  id: string;
  datasetId: string;
  seller: string;
  age: number;
  price: string;
  priceAtomic: string;
  fresh: boolean;
  limit: number;
  observedAt: number;
  payloadHash: string;
  metaBlock: string;
  status: string;
  /** Frozen pricing basis at post time. */
  curve: { p0: string; floor: string; aMax: number; halfLife: number; halving: boolean };
  demandParams: { baseline: string; k: string; maxMult: string };
};

export type MarketDataset = {
  id: string;
  slug: string;
  name: string;
  symbol: string;
  schema: string;
  source: string;
  feedUrl: string;
  payee: string;
  publisher: string;
  maxAge: number;
  active: boolean;
  createdAt: string;
  curve: { p0: string; floor: string; aMax: number; halfLife: number; halving: boolean };
  demandParams: { baseline: string; k: string; maxMult: string };
  snapshots: MarketSnapshot[];
  bestPrice: string | null;
  freshCount: number;
  effectiveDemand: string;
};

export type MarketState = {
  network: string;
  chainName: string;
  facilitatorUrl: string;
  feePayer: string | null;
  explorerBase: string;
  mirrorNode: string;
  asset: { id: string; symbol: string; decimals: number };
  quoteTtlSeconds: number;
  demandEnabled: boolean;
  datasets: MarketDataset[];
  buyer: { accountId: string | null; balance: string; hbar: string } | null;
  seller: { accountId: string | null; balance: string; hbar: string } | null;
  serverTime: number;
};

export async function marketState(config = readConfig(), at = nowSec()): Promise<MarketState> {
  await ensureSeeded(config);
  const store = await withLock(() => readStore(config));
  const views = viewsFor(store, config, at);
  const [buyerAccount, sellerAccount, support] = await Promise.all([
    config.buyer ? fetchMirrorAccount(config.network, config.buyer.accountId).catch(() => null) : null,
    config.seller ? fetchMirrorAccount(config.network, config.seller.accountId).catch(() => null) : null,
    facilitatorSupport(config),
  ]);
  const feePayer = support ? facilitatorFeePayer(support, config.network) : null;

  const datasets = store.datasets.map((dataset) => {
    const snapshots = views
      .filter((view) => view.datasetId === dataset.id)
      .sort((a, b) => Number(b.id) - Number(a.id))
      .map((view) => ({
        id: view.id,
        datasetId: view.datasetId,
        seller: view.seller,
        age: view.age,
        price: formatAmount(view.price, config.asset.decimals),
        priceAtomic: view.price.toString(),
        fresh: view.fresh,
        limit: view.limit,
        observedAt: view.observedAt,
        payloadHash: view.payloadHash,
        metaBlock: view.metaBlock,
        status: view.status,
        curve: {
          p0: formatAmount(view.curve.p0, config.asset.decimals),
          floor: formatAmount(view.curve.floor, config.asset.decimals),
          aMax: Number(view.curve.aMax),
          halfLife: Number(view.curve.halfLife),
          halving: view.curve.halving,
        },
        demandParams: {
          baseline: view.demand.baseline.toString(),
          k: view.demand.k.toString(),
          maxMult: view.demand.maxMult.toString(),
        },
      }));
    const fresh = snapshots.filter((snapshot) => snapshot.fresh);
    const best = fresh.reduce<bigint | null>((bestValue, snapshot) => {
      const value = BigInt(snapshot.priceAtomic);
      return bestValue === null || value < bestValue ? value : bestValue;
    }, null);
    return {
      id: dataset.id,
      slug: dataset.slug,
      name: dataset.name,
      symbol: dataset.symbol,
      schema: dataset.schema,
      source: dataset.source,
      feedUrl: dataset.feedUrl,
      payee: dataset.payee,
      publisher: dataset.publisher,
      maxAge: dataset.maxAge,
      active: dataset.active,
      createdAt: dataset.createdAt,
      curve: {
        p0: formatAmount(dataset.curve.p0, config.asset.decimals),
        floor: formatAmount(dataset.curve.floor, config.asset.decimals),
        aMax: Number(dataset.curve.aMax),
        halfLife: Number(dataset.curve.halfLife),
        halving: dataset.curve.halving,
      },
      demandParams: {
        baseline: dataset.demand.baseline.toString(),
        k: dataset.demand.k.toString(),
        maxMult: dataset.demand.maxMult.toString(),
      },
      snapshots,
      bestPrice: best === null ? null : formatAmount(best, config.asset.decimals),
      freshCount: fresh.length,
      effectiveDemand: (config.demandEnabled ? demandOf(store.demand[dataset.id], at) : 0n).toString(),
    };
  });

  return {
    network: config.network,
    chainName: isTestnet(config.network) ? "Hedera Testnet" : "Hedera Mainnet",
    facilitatorUrl: config.facilitatorUrl,
    feePayer,
    explorerBase: hashscanBaseUrl(config.network),
    mirrorNode: mirrorNodeUrl(config.network),
    asset: config.asset,
    quoteTtlSeconds: config.quoteTtlSeconds,
    demandEnabled: config.demandEnabled,
    datasets,
    buyer: config.buyer
      ? {
          accountId: config.buyer.accountId,
          balance: formatAmount(tokenBalance(buyerAccount, config.asset.id), config.asset.decimals),
          hbar: formatAmount(tokenBalance(buyerAccount, "0.0.0"), 8),
        }
      : null,
    seller: config.seller
      ? {
          accountId: config.seller.accountId,
          balance: formatAmount(tokenBalance(sellerAccount, config.asset.id), config.asset.decimals),
          hbar: formatAmount(tokenBalance(sellerAccount, "0.0.0"), 8),
        }
      : null,
    serverTime: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Quotes
// ---------------------------------------------------------------------------

let supportCache: { url: string; at: number; support: FacilitatorSupport } | null = null;

export async function facilitatorSupport(config = readConfig()): Promise<FacilitatorSupport | null> {
  const now = Date.now();
  if (supportCache && supportCache.url === config.facilitatorUrl && now - supportCache.at < 60_000) {
    return supportCache.support;
  }
  try {
    const support = await fetchFacilitatorSupport(config.facilitatorUrl);
    supportCache = { url: config.facilitatorUrl, at: now, support };
    return support;
  } catch {
    return null;
  }
}

function resolveQuoteAt(
  snapshot: SnapshotRecord,
  atParam: number | undefined,
  config: HalflifeConfig,
  mode: "quote" | "pay",
): number {
  const now = nowSec();
  let at: number;
  if (atParam !== undefined) {
    if (!Number.isFinite(atParam) || !Number.isInteger(atParam) || atParam <= 0) {
      throw new HalflifeError(400, "BAD_QUOTE_TIME", "at must be a positive integer unix timestamp");
    }
    at = atParam;
  } else if (mode === "pay") {
    // Stable fallback: the same URL returns the same amount for 5 minutes, so
    // an x402 retry matches the challenge even if a few seconds pass.
    at = Math.floor(now / QUOTE_BUCKET_SECONDS) * QUOTE_BUCKET_SECONDS;
    if (at < snapshot.observedAt) at = snapshot.observedAt;
  } else {
    at = now;
  }
  if (at > now + config.quoteFutureSkewSeconds) {
    throw new HalflifeError(400, "QUOTE_IN_FUTURE", "quote timestamp is in the future");
  }
  if (at < snapshot.observedAt) at = snapshot.observedAt;
  if (now - at > config.quoteTtlSeconds) {
    throw new HalflifeError(400, "QUOTE_EXPIRED", "quote has expired; request a new quote");
  }
  return at;
}

export async function quoteSnapshot(
  id: string,
  atParam: number | undefined,
  config = readConfig(),
  mode: "quote" | "pay" = "quote",
): Promise<Quote> {
  const store = await withLock(() => readStore(config));
  const snapshot = store.snapshots.find((entry) => entry.id === id);
  if (!snapshot) throw new HalflifeError(404, "SNAPSHOT_NOT_FOUND", `snapshot ${id} not found`);
  const dataset = store.datasets.find((entry) => entry.id === snapshot.datasetId);
  if (!dataset) throw new HalflifeError(404, "DATASET_NOT_FOUND", `dataset ${snapshot.datasetId} not found`);
  if (!dataset.active) throw new HalflifeError(410, "DATASET_INACTIVE", `dataset ${dataset.id} is inactive`);

  const at = resolveQuoteAt(snapshot, atParam, config, mode);
  const age = at - snapshot.observedAt;
  if (snapshot.status !== "FRESH" || age > snapshot.limit) {
    throw new HalflifeError(410, "STALE", `snapshot ${id} is STALE and cannot be bought`, {
      snapshotId: id,
      age,
      limit: snapshot.limit,
      observedAt: snapshot.observedAt,
    });
  }

  const demand = config.demandEnabled ? demandOf(store.demand[dataset.id], at) : 0n;
  const price = computePrice(snapshot.curve, snapshot.demand, BigInt(age), demand);
  if (price <= 0n) throw new HalflifeError(500, "ZERO_PRICE", "computed price is zero");

  const support = await facilitatorSupport(config);
  const feePayer = support ? facilitatorFeePayer(support, config.network) : null;
  const payUrl = `${config.publicBaseUrl}/api/data/${id}?at=${at}`;
  const quoteId = hashCanonical(canonicalJson({ snapshotId: id, at, price: price.toString() })).slice(2, 18);

  return {
    ok: true,
    snapshotId: id,
    datasetId: dataset.id,
    feed: dataset.slug,
    name: dataset.name,
    ageSeconds: age,
    quoteAt: at,
    expiresAt: at + config.quoteTtlSeconds,
    priceAtomic: price.toString(),
    priceUsd: formatAmount(price, config.asset.decimals),
    asset: config.asset,
    network: config.network,
    payTo: snapshot.seller,
    facilitator: config.facilitatorUrl,
    feePayer,
    payUrl,
    fresh: true,
    maxAge: snapshot.limit,
    observedAt: snapshot.observedAt,
    payloadHash: snapshot.payloadHash,
    quoteId,
  };
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

export type RecordPurchaseInput = {
  snapshotId: string;
  datasetId: string;
  payer: string;
  age: number;
  price: string;
  asset: string;
  network: string;
  transactionId: string;
  quoteAt: number;
  payloadHash: string;
};

export async function recordPurchase(input: RecordPurchaseInput, config = readConfig()): Promise<LedgerEntry> {
  return mutate(config, (store) => {
    const existing = store.ledger.find((entry) => entry.transactionId === input.transactionId);
    if (existing) return existing;
    const entry: LedgerEntry = {
      id: String(++store.counters.ledger),
      snapshotId: input.snapshotId,
      datasetId: input.datasetId,
      payer: input.payer,
      age: Math.trunc(input.age),
      price: input.price,
      asset: input.asset,
      network: input.network,
      transactionId: input.transactionId,
      quoteAt: input.quoteAt,
      createdAt: new Date().toISOString(),
      payloadHash: input.payloadHash,
    };
    store.ledger.push(entry);
    const at = nowSec();
    store.demand[input.datasetId] = recordAccess(store.demand[input.datasetId], at);
    return entry;
  });
}

export function listLedger(
  opts: { limit?: number; snapshotId?: string; payer?: string; datasetId?: string } = {},
  config = readConfig(),
): Promise<LedgerEntry[]> {
  return withLock(async () => {
    const store = await readStore(config);
    return store.ledger
      .filter((entry) => (opts.snapshotId ? entry.snapshotId === opts.snapshotId : true))
      .filter((entry) => (opts.payer ? entry.payer.toLowerCase() === opts.payer.toLowerCase() : true))
      .filter((entry) => (opts.datasetId ? entry.datasetId === opts.datasetId : true))
      .sort((a, b) => Number(b.id) - Number(a.id))
      .slice(0, opts.limit ?? 50);
  });
}

function hourlySpent(config: HalflifeConfig, store: StoreData): bigint {
  const cutoff = Date.now() - 60 * 60 * 1000;
  return store.ledger.reduce((sum, entry) => {
    const created = Date.parse(entry.createdAt);
    if (!Number.isFinite(created) || created < cutoff) return sum;
    return sum + BigInt(entry.price);
  }, 0n);
}

export async function checkBuy(
  datasetId: string,
  price: bigint,
  config = readConfig(),
): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> {
  const store = await withLock(() => readStore(config));
  const dataset = store.datasets.find((entry) => entry.id === datasetId);
  const sellerOwned = Boolean(dataset && config.seller && dataset.publisher === config.seller.accountId);
  if (!config.allowedDatasets.has(datasetId) && !sellerOwned) {
    return { ok: false, status: 403, code: "DATASET_NOT_ALLOWED", message: `dataset ${datasetId} is not on the demo allowlist` };
  }
  if (price > config.maxBuyAtomic) {
    return {
      ok: false,
      status: 403,
      code: "MAX_BUY_EXCEEDED",
      message: `price ${formatAmount(price, config.asset.decimals)} exceeds the per-buy cap`,
    };
  }
  const spent = hourlySpent(config, store);
  if (spent + price > config.hourlyBudgetAtomic) {
    return {
      ok: false,
      status: 429,
      code: "HOURLY_BUDGET_EXCEEDED",
      message: `hourly demo budget exhausted (${formatAmount(spent, config.asset.decimals)} spent)`,
    };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Ingestion + verification
// ---------------------------------------------------------------------------

export type IngestResult = {
  datasetId: string;
  feed: string;
  posted: boolean;
  reason?: string;
  snapshotId?: string;
  payloadHash: string;
  observedAt: number;
  ageSeconds: number;
  display: string;
  sourceLabel: string;
};

export async function ingestDataset(
  datasetId: string,
  opts: { force?: boolean; publisher?: string } = {},
  config = readConfig(),
): Promise<IngestResult> {
  const dataset = await getDataset(datasetId, config);
  const feed = await fetchFeed(dataset);
  const result = await postSnapshot(
    {
      datasetId,
      canonical: feed.canonical,
      metaBlock: feed.metaBlock,
      observedAt: feed.observedAt,
      publisher: opts.publisher,
      force: opts.force,
    },
    config,
  );
  return {
    datasetId,
    feed: dataset.slug,
    posted: result.posted,
    reason: result.reason,
    snapshotId: result.snapshot?.id,
    payloadHash: result.payloadHash,
    observedAt: feed.observedAt,
    ageSeconds: Math.max(0, nowSec() - feed.observedAt),
    display: feed.display,
    sourceLabel: feed.sourceLabel,
  };
}

export type VerifyResult = {
  status: "VERIFIED" | "MISMATCH" | "UNVERIFIABLE";
  snapshotId: string;
  datasetId: string;
  source: string;
  payloadHash: string;
  localHash: string;
  detail: string;
  observedAt: number;
  ageSeconds: number;
};

export async function verifySnapshot(id: string, config = readConfig()): Promise<VerifyResult> {
  const { snapshot, canonical, payload } = await readPayload(id, config);
  const localHash = hashCanonical(canonical);
  const base = {
    snapshotId: id,
    datasetId: snapshot.datasetId,
    payloadHash: snapshot.payloadHash,
    localHash,
    observedAt: snapshot.observedAt,
    ageSeconds: Math.max(0, nowSec() - snapshot.observedAt),
  };
  if (localHash.toLowerCase() !== snapshot.payloadHash.toLowerCase()) {
    return { ...base, status: "MISMATCH", source: "unknown", detail: "stored payload hash does not match the committed hash" };
  }

  const record = payload as Record<string, unknown>;
  const source = String(record["source"] ?? "unknown");
  if (source === "chainlink") {
    const arb = arbClient();
    const round = await readChainlinkRound(arb, BigInt(String(record["roundId"])));
    const rebuilt = buildChainlinkPayload({
      feed: String(record["feed"]),
      roundId: BigInt(String(record["roundId"])),
      answer: round.answer,
      decimals: round.decimals,
      startedAt: round.startedAt,
      updatedAt: round.updatedAt,
      answeredInRound: round.answeredInRound,
      sourceBlock: BigInt(String(record["sourceBlock"])),
    });
    const rebuiltHash = hashCanonical(canonicalJson(rebuilt as unknown as Record<string, unknown>));
    if (rebuiltHash.toLowerCase() !== snapshot.payloadHash.toLowerCase()) {
      return { ...base, status: "MISMATCH", source, detail: "Chainlink round re-read does not reproduce the committed hash" };
    }
    return {
      ...base,
      status: "VERIFIED",
      source,
      detail: `Chainlink round ${String(record["roundId"])} re-read at source block ${String(record["sourceBlock"])}`,
    };
  }

  if (source === "arbgas") {
    const arb = arbClient();
    const result = await fetchArbGas(arb, String(record["feed"]), BigInt(String(record["sourceBlock"])));
    const rebuilt = buildArbGasPayload({
      feed: String(record["feed"]),
      values: result.payload.pricesWei.map((value) => BigInt(value)),
      sourceBlock: BigInt(String(record["sourceBlock"])),
    });
    const rebuiltHash = hashCanonical(canonicalJson(rebuilt as unknown as Record<string, unknown>));
    if (rebuiltHash.toLowerCase() !== snapshot.payloadHash.toLowerCase()) {
      return { ...base, status: "MISMATCH", source, detail: "Arbitrum gas precompile re-read does not reproduce the committed hash" };
    }
    return {
      ...base,
      status: "VERIFIED",
      source,
      detail: `Arbitrum gas precompile re-read at block ${String(record["sourceBlock"])}`,
    };
  }

  return {
    ...base,
    status: "UNVERIFIABLE",
    source,
    detail: `${source} is attested by the publisher (no source block to re-anchor); local payload matches the committed hash`,
  };
}

export type SellerView = {
  dataset: DatasetRecord;
  latest: SnapshotView | null;
  freshCount: number;
};

export async function sellerView(config = readConfig()): Promise<SellerView[]> {
  const store = await withLock(() => readStore(config));
  const views = viewsFor(store, config, nowSec());
  const publisher = config.seller?.accountId ?? config.buyer?.accountId;
  return store.datasets
    .filter((dataset) => (publisher ? dataset.publisher === publisher : true))
    .map((dataset) => {
      const own = views.filter((view) => view.datasetId === dataset.id).sort((a, b) => Number(b.id) - Number(a.id));
      return { dataset, latest: own[0] ?? null, freshCount: own.filter((view) => view.fresh).length };
    });
}

export type HealthState = {
  ok: boolean;
  network: string;
  asset: { id: string; symbol: string; decimals: number };
  facilitator: { url: string; hedera: boolean; feePayer: string | null; error: string | null };
  buyer: { accountId: string | null; hbar: string; asset: string; associated: boolean } | null;
  seller: { accountId: string | null; hbar: string; asset: string; associated: boolean } | null;
  counts: { datasets: number; snapshots: number; purchases: number };
  serverTime: number;
};

export async function healthState(config = readConfig()): Promise<HealthState> {
  const store = await withLock(() => readStore(config));
  const support = await facilitatorSupport(config);
  const feePayer = support ? facilitatorFeePayer(support, config.network) : null;
  const [buyer, seller] = await Promise.all([
    config.buyer ? fetchMirrorAccount(config.network, config.buyer.accountId).catch(() => null) : null,
    config.seller ? fetchMirrorAccount(config.network, config.seller.accountId).catch(() => null) : null,
  ]);
  const associated = (account: MirrorAccount | null) => {
    if (!account) return false;
    if (config.asset.id === "0.0.0") return true;
    return account.maxAutomaticTokenAssociations === -1 || account.tokens.some((token) => token.token_id === config.asset.id);
  };
  return {
    ok: Boolean(support),
    network: config.network,
    asset: config.asset,
    facilitator: {
      url: config.facilitatorUrl,
      hedera: Boolean(support?.kinds.some((kind) => kind.network === config.network && kind.scheme === "exact")),
      feePayer,
      error: support ? null : "facilitator /supported unreachable",
    },
    buyer: config.buyer
      ? {
          accountId: config.buyer.accountId,
          hbar: formatAmount(tokenBalance(buyer, "0.0.0"), 8),
          asset: formatAmount(tokenBalance(buyer, config.asset.id), config.asset.decimals),
          associated: associated(buyer),
        }
      : null,
    seller: config.seller
      ? {
          accountId: config.seller.accountId,
          hbar: formatAmount(tokenBalance(seller, "0.0.0"), 8),
          asset: formatAmount(tokenBalance(seller, config.asset.id), config.asset.decimals),
          associated: associated(seller),
        }
      : null,
    counts: { datasets: store.datasets.length, snapshots: store.snapshots.length, purchases: store.ledger.length },
    serverTime: Date.now(),
  };
}

export { isoOf };
