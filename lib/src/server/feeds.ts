import { createPublicClient, http, keccak256, stringToHex, type Address, type Hex, type PublicClient } from "viem";

import type { DatasetRecord } from "../types.ts";

// ---------------------------------------------------------------------------
// Live source definitions + canonical payload builders.
//
// Every payload is canonical JSON (sorted keys, no whitespace). Ingestion and
// verification build bytes through the same builders, so the committed
// keccak256 hash is reproducible from the source.
// ---------------------------------------------------------------------------

export const ARB_RPC_URL = process.env.ARB_RPC_URL ?? "https://arb1.arbitrum.io/rpc";
export const ARB_CHAIN_ID = 42_161;
export const CHAINLINK_ETH_USD: Address = "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612";
export const ARB_GAS_PRECOMPILE: Address = "0x000000000000000000000000000000000000006c";
export const POLYMARKET_TOP_MARKET_URL =
  "https://gamma-api.polymarket.com/markets?limit=1&active=true&closed=false&order=volume24hr&ascending=false";
export const COINGECKO_HBAR_URL =
  "https://api.coingecko.com/api/v3/simple/price?ids=hedera-hashgraph&vs_currencies=usd&include_last_updated_at=true";

// --- canonical JSON ---------------------------------------------------------

function canonicalValue(value: unknown): string {
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalValue(entry)}`).join(",")}}`;
}

/** Deterministic serialization: stable key order, no whitespace. */
export function canonicalJson(payload: Record<string, unknown>): string {
  return canonicalValue(payload);
}

/** keccak256 over the canonical UTF-8 bytes. */
export function hashCanonical(canonical: string): Hex {
  return keccak256(stringToHex(canonical));
}

// --- formatting -------------------------------------------------------------

export function formatFixedPoint(value: bigint, decimals: number): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const base = 10n ** BigInt(decimals);
  const head = (abs / base).toString();
  const tail = (abs % base).toString().padStart(decimals, "0");
  return `${negative ? "-" : ""}${head}.${tail}`;
}

export function isoOf(seconds: number | bigint): string {
  return new Date(Number(seconds) * 1000).toISOString();
}

// --- source ABIs (minimal, local so viem infers exact types) ----------------

const chainlinkAbi = [
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint80" }, { type: "int256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint80" }],
  },
  {
    type: "function",
    name: "getRoundData",
    stateMutability: "view",
    inputs: [{ name: "roundId", type: "uint80" }],
    outputs: [{ type: "uint80" }, { type: "int256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint80" }],
  },
] as const;

const arbGasAbi = [
  {
    type: "function",
    name: "getPricesInWei",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { type: "uint256" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "uint256" },
    ],
  },
] as const;

export function arbClient(): PublicClient {
  return createPublicClient({ transport: http(ARB_RPC_URL, { timeout: 15_000, retryCount: 1 }) }) as PublicClient;
}

// --- dataset 1: Chainlink ETH/USD --------------------------------------------

export type ChainlinkPayload = {
  source: "chainlink";
  feed: string;
  chainId: number;
  contract: string;
  roundId: string;
  answer: string;
  decimals: number;
  startedAt: number;
  updatedAt: number;
  answeredInRound: string;
  sourceBlock: number;
};

export function buildChainlinkPayload(args: {
  feed: string;
  roundId: bigint;
  answer: bigint;
  decimals: number;
  startedAt: bigint;
  updatedAt: bigint;
  answeredInRound: bigint;
  sourceBlock: bigint;
}): ChainlinkPayload {
  return {
    source: "chainlink",
    feed: args.feed,
    chainId: ARB_CHAIN_ID,
    contract: CHAINLINK_ETH_USD,
    roundId: args.roundId.toString(),
    answer: args.answer.toString(),
    decimals: args.decimals,
    startedAt: Number(args.startedAt),
    updatedAt: Number(args.updatedAt),
    answeredInRound: args.answeredInRound.toString(),
    sourceBlock: Number(args.sourceBlock),
  };
}

export async function fetchChainlinkSpot(
  arb: PublicClient,
  feed: string,
): Promise<{ payload: ChainlinkPayload; observedAt: number; metaBlock: bigint; display: string }> {
  const [decimals, round, sourceBlock] = await Promise.all([
    arb.readContract({ address: CHAINLINK_ETH_USD, abi: chainlinkAbi, functionName: "decimals" }),
    arb.readContract({ address: CHAINLINK_ETH_USD, abi: chainlinkAbi, functionName: "latestRoundData" }),
    arb.getBlockNumber(),
  ]);
  const [roundId, answer, startedAt, updatedAt, answeredInRound] = round;
  const payload = buildChainlinkPayload({
    feed,
    roundId,
    answer,
    decimals,
    startedAt,
    updatedAt,
    answeredInRound,
    sourceBlock,
  });
  return {
    payload,
    observedAt: Number(updatedAt),
    metaBlock: sourceBlock,
    display: `$${formatFixedPoint(answer, decimals)} (round ${roundId.toString()})`,
  };
}

export async function readChainlinkRound(
  arb: PublicClient,
  roundId: bigint,
): Promise<{ answer: bigint; startedAt: bigint; updatedAt: bigint; answeredInRound: bigint; decimals: number }> {
  const [decimals, round] = await Promise.all([
    arb.readContract({ address: CHAINLINK_ETH_USD, abi: chainlinkAbi, functionName: "decimals" }),
    arb.readContract({ address: CHAINLINK_ETH_USD, abi: chainlinkAbi, functionName: "getRoundData", args: [roundId] }),
  ]);
  const [, answer, startedAt, updatedAt, answeredInRound] = round;
  return { answer, startedAt, updatedAt, answeredInRound, decimals };
}

// --- dataset 2: Arbitrum gas precompile --------------------------------------

export type ArbGasPayload = {
  source: "arbgas";
  feed: string;
  chainId: number;
  contract: string;
  sourceBlock: number;
  pricesWei: string[];
};

export function buildArbGasPayload(args: { feed: string; values: readonly bigint[]; sourceBlock: bigint }): ArbGasPayload {
  return {
    source: "arbgas",
    feed: args.feed,
    chainId: ARB_CHAIN_ID,
    contract: ARB_GAS_PRECOMPILE,
    sourceBlock: Number(args.sourceBlock),
    pricesWei: args.values.map((value) => value.toString()),
  };
}

export async function fetchArbGas(
  arb: PublicClient,
  feed: string,
  atBlock?: bigint,
): Promise<{ payload: ArbGasPayload; observedAt: number; metaBlock: bigint; display: string }> {
  const sourceBlock = atBlock ?? (await arb.getBlockNumber());
  const [values, block] = await Promise.all([
    arb.readContract({
      address: ARB_GAS_PRECOMPILE,
      abi: arbGasAbi,
      functionName: "getPricesInWei",
      blockNumber: sourceBlock,
    }),
    arb.getBlock({ blockNumber: sourceBlock }),
  ]);
  const payload = buildArbGasPayload({ feed, values: [...values], sourceBlock });
  return {
    payload,
    observedAt: Number(block.timestamp),
    metaBlock: sourceBlock,
    display: `L2tx=${values[0].toString()}wei L1unit=${values[1].toString()}wei`,
  };
}

// --- dataset 3: Polymarket Gamma API (attested-only) -------------------------

export type PolymarketPayload = {
  source: "polymarket";
  feed: string;
  attestedOnly: true;
  sourceBlock: 0;
  conditionId: string;
  question: string;
  slug: string;
  outcomes: string[];
  outcomePrices: string[];
  volume24hr: number;
  apiUpdatedAt: string;
  endDate: string;
};

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("expected an object");
  }
  return value as Record<string, unknown>;
}

function asString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== "string") throw new Error(`field ${field} is not a string`);
  return value;
}

function asStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error(`field ${field} is not a string array`);
  }
  return value as string[];
}

export async function fetchPolymarket(
  feed: string,
): Promise<{ payload: PolymarketPayload; observedAt: number; metaBlock: bigint; display: string }> {
  const response = await fetch(POLYMARKET_TOP_MARKET_URL, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`polymarket Gamma API HTTP ${response.status}`);
  const markets = (await response.json()) as unknown;
  if (!Array.isArray(markets) || markets.length === 0) throw new Error("polymarket Gamma API returned no markets");
  const market = asRecord(markets[0]);
  const outcomes = asStringArray(JSON.parse(asString(market, "outcomes")) as unknown, "outcomes");
  const outcomePrices = asStringArray(JSON.parse(asString(market, "outcomePrices")) as unknown, "outcomePrices");
  if (outcomes.length !== outcomePrices.length) throw new Error("polymarket outcomes/prices length mismatch");
  const volume = market["volume24hr"];
  if (typeof volume !== "number") throw new Error("polymarket field volume24hr is not a number");
  const payload: PolymarketPayload = {
    source: "polymarket",
    feed,
    attestedOnly: true,
    sourceBlock: 0,
    conditionId: asString(market, "conditionId"),
    question: asString(market, "question"),
    slug: asString(market, "slug"),
    outcomes,
    outcomePrices,
    volume24hr: volume,
    apiUpdatedAt: asString(market, "updatedAt"),
    endDate: asString(market, "endDate"),
  };
  const pairs = outcomes.map((outcome, index) => `${outcome}=${outcomePrices[index]}`).join(" / ");
  return {
    payload,
    observedAt: Math.floor(Date.now() / 1000),
    metaBlock: 1n,
    display: `${payload.question} [${pairs}]`,
  };
}

// --- dataset 4: HBAR/USD (CoinGecko, attested-only) --------------------------

export type CoingeckoPayload = {
  source: "coingecko";
  feed: string;
  attestedOnly: true;
  sourceBlock: 0;
  assetId: "hedera-hashgraph";
  usd: number;
  lastUpdatedAt: number;
};

export async function fetchHbarUsd(
  feed: string,
): Promise<{ payload: CoingeckoPayload; observedAt: number; metaBlock: bigint; display: string }> {
  const response = await fetch(COINGECKO_HBAR_URL, {
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
    headers: { accept: "application/json", "user-agent": "halflife-demo" },
  });
  if (!response.ok) throw new Error(`coingecko HTTP ${response.status}`);
  const body = asRecord(await response.json());
  const entry = asRecord(body["hedera-hashgraph"]);
  const usd = entry["usd"];
  if (typeof usd !== "number") throw new Error("coingecko HBAR price missing");
  const updatedAt = typeof entry["last_updated_at"] === "number" ? entry["last_updated_at"] : Math.floor(Date.now() / 1000);
  const payload: CoingeckoPayload = {
    source: "coingecko",
    feed,
    attestedOnly: true,
    sourceBlock: 0,
    assetId: "hedera-hashgraph",
    usd,
    lastUpdatedAt: updatedAt,
  };
  return { payload, observedAt: updatedAt, metaBlock: 1n, display: `HBAR $${usd}` };
}

// --- seller-registered feeds: Yahoo chart or generic JSON --------------------

export type YahooPayload = {
  source: "yahoo";
  feed: string;
  attestedOnly: true;
  sourceBlock: 0;
  symbol: string;
  price: number;
  currency: string;
  exchange: string;
  previousClose: number;
  marketTime: number;
};

export async function fetchYahooQuote(
  feedUrl: string,
  feed: string,
): Promise<{ payload: YahooPayload; observedAt: number; metaBlock: bigint; display: string }> {
  const response = await fetch(feedUrl, {
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
    headers: { "user-agent": "Mozilla/5.0", accept: "application/json" },
  });
  if (!response.ok) throw new Error(`feed HTTP ${response.status}`);
  const body = (await response.json()) as {
    chart?: { result?: Array<{ meta?: Record<string, unknown> }>; error?: unknown };
  };
  const meta = body.chart?.result?.[0]?.meta;
  if (!meta) throw new Error(`feed returned no chart.result[0].meta: ${JSON.stringify(body.chart?.error ?? null)}`);
  const price = Number(meta.regularMarketPrice);
  const marketTime = Number(meta.regularMarketTime);
  if (!Number.isFinite(price) || !Number.isFinite(marketTime) || marketTime <= 0) {
    throw new Error("feed missing regularMarketPrice/regularMarketTime");
  }
  const payload: YahooPayload = {
    source: "yahoo",
    feed,
    attestedOnly: true,
    sourceBlock: 0,
    symbol: String(meta.symbol ?? ""),
    price,
    currency: String(meta.currency ?? ""),
    exchange: String(meta.fullExchangeName ?? ""),
    previousClose: Number(meta.previousClose ?? meta.chartPreviousClose ?? 0),
    marketTime,
  };
  return {
    payload,
    observedAt: marketTime,
    metaBlock: 1n,
    display: `${payload.symbol} ${payload.price} ${payload.currency}`,
  };
}

export type HttpPayload = {
  source: "http";
  feed: string;
  attestedOnly: true;
  sourceBlock: 0;
  url: string;
  body: unknown;
};

export async function fetchHttpJson(
  feedUrl: string,
  feed: string,
): Promise<{ payload: HttpPayload; observedAt: number; metaBlock: bigint; display: string }> {
  const response = await fetch(feedUrl, { cache: "no-store", signal: AbortSignal.timeout(15_000), headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`feed HTTP ${response.status}`);
  const body = (await response.json()) as unknown;
  const payload: HttpPayload = {
    source: "http",
    feed,
    attestedOnly: true,
    sourceBlock: 0,
    url: feedUrl,
    body,
  };
  return { payload, observedAt: Math.floor(Date.now() / 1000), metaBlock: 1n, display: `${feedUrl} (HTTP JSON)` };
}

// --- dispatch ---------------------------------------------------------------

export type FeedResult = {
  payload: Record<string, unknown>;
  canonical: string;
  observedAt: number;
  metaBlock: bigint;
  display: string;
  sourceLabel: string;
};

export async function fetchFeed(dataset: DatasetRecord): Promise<FeedResult> {
  const feed = dataset.slug;
  switch (dataset.source) {
    case "chainlink": {
      const result = await fetchChainlinkSpot(arbClient(), feed);
      return {
        payload: result.payload as unknown as Record<string, unknown>,
        canonical: canonicalJson(result.payload as unknown as Record<string, unknown>),
        observedAt: result.observedAt,
        metaBlock: result.metaBlock,
        display: result.display,
        sourceLabel: `arb:${result.metaBlock.toString()}`,
      };
    }
    case "arbgas": {
      const result = await fetchArbGas(arbClient(), feed);
      return {
        payload: result.payload as unknown as Record<string, unknown>,
        canonical: canonicalJson(result.payload as unknown as Record<string, unknown>),
        observedAt: result.observedAt,
        metaBlock: result.metaBlock,
        display: result.display,
        sourceLabel: `arb:${result.metaBlock.toString()}`,
      };
    }
    case "polymarket": {
      const result = await fetchPolymarket(feed);
      return {
        payload: result.payload as unknown as Record<string, unknown>,
        canonical: canonicalJson(result.payload as unknown as Record<string, unknown>),
        observedAt: result.observedAt,
        metaBlock: result.metaBlock,
        display: result.display,
        sourceLabel: "attested-only",
      };
    }
    case "coingecko": {
      const result = await fetchHbarUsd(feed);
      return {
        payload: result.payload as unknown as Record<string, unknown>,
        canonical: canonicalJson(result.payload as unknown as Record<string, unknown>),
        observedAt: result.observedAt,
        metaBlock: result.metaBlock,
        display: result.display,
        sourceLabel: "attested-only",
      };
    }
    case "yahoo": {
      const result = await fetchYahooQuote(dataset.feedUrl, feed);
      return {
        payload: result.payload as unknown as Record<string, unknown>,
        canonical: canonicalJson(result.payload as unknown as Record<string, unknown>),
        observedAt: result.observedAt,
        metaBlock: result.metaBlock,
        display: result.display,
        sourceLabel: "attested-only",
      };
    }
    default: {
      const result = await fetchHttpJson(dataset.feedUrl, feed);
      return {
        payload: result.payload as unknown as Record<string, unknown>,
        canonical: canonicalJson(result.payload as unknown as Record<string, unknown>),
        observedAt: result.observedAt,
        metaBlock: result.metaBlock,
        display: result.display,
        sourceLabel: "attested-only",
      };
    }
  }
}

/** Parse a stored payload for the verifier. */
export function parseFeedPayload(value: unknown): Record<string, unknown> {
  const record = asRecord(value);
  return record;
}
