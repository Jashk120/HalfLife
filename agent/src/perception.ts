import { buyWithX402, createHederaX402Client, type X402ClientBundle } from "@halflife/core";

import type { AgentConfig } from "./config.ts";
import type { DataPurchase, Perception, Signals } from "./types.ts";

type MarketSnapshot = {
  id: string;
  datasetId: string;
  observedAt: number;
  age: number;
  price: string;
  priceAtomic: string;
  fresh: boolean;
  limit: number;
  payloadHash: string;
};

type MarketDataset = {
  id: string;
  slug: string;
  name: string;
  maxAge: number;
  snapshots: MarketSnapshot[];
};

export type MarketStateResponse = {
  network: string;
  serverTime: number;
  asset: { id: string; symbol: string; decimals: number };
  datasets: MarketDataset[];
};

type Quote = {
  ok: true;
  snapshotId: string;
  datasetId: string;
  feed: string;
  ageSeconds: number;
  priceAtomic: string;
  priceUsd: string;
  asset: { id: string; symbol: string; decimals: number };
  network: string;
  payTo: string;
  payUrl: string;
  fresh: boolean;
  maxAge: number;
  observedAt: number;
  payloadHash: string;
};

type PaidBody = {
  ok: true;
  snapshot: { id: string; datasetId: string; observedAt: number; age: number; payloadHash: string };
  quote: { priceAtomic: string; priceUsd: string; asset: { id: string; symbol: string; decimals: number } };
  payload: Record<string, unknown>;
};

let cachedBundle: { key: string; bundle: X402ClientBundle } | null = null;

function buyerBundle(config: AgentConfig, maxAtomic: bigint): X402ClientBundle {
  const key = `${config.network}|${config.accountId}|${config.privateKey.slice(0, 12)}|${maxAtomic.toString()}`;
  if (cachedBundle && cachedBundle.key === key) return cachedBundle.bundle;
  const bundle = createHederaX402Client({
    network: config.network,
    accountId: config.accountId,
    privateKey: config.privateKey,
    assetId: config.halflife.asset.id,
    maxAmountPerPayment: maxAtomic.toString(),
  });
  cachedBundle = { key, bundle };
  return bundle;
}

export async function fetchMarketState(config: AgentConfig): Promise<MarketStateResponse> {
  const url = `${config.appBaseUrl}/api/market`;
  let response: Response;
  try {
    response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new Error(
      `Halflife app is not reachable at ${config.appBaseUrl}. Start it with \`npm run dev\` (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!response.ok) throw new Error(`GET /api/market failed: HTTP ${response.status}`);
  return (await response.json()) as MarketStateResponse;
}

export type Candidate = {
  dataset: MarketDataset;
  snapshot: MarketSnapshot;
};

export function selectCandidates(
  state: MarketStateResponse,
  config: AgentConfig,
): { candidates: Candidate[]; missing: string[] } {
  const candidates: Candidate[] = [];
  const missing: string[] = [];
  const now = Math.floor(Date.now() / 1000);

  for (const datasetId of config.guardrails.allowedDatasets) {
    const dataset = state.datasets.find((entry) => entry.id === datasetId);
    if (!dataset) {
      missing.push(`dataset ${datasetId} not registered`);
      continue;
    }
    const fresh = dataset.snapshots
      .filter((snapshot) => snapshot.fresh)
      .filter((snapshot) => now - snapshot.observedAt <= config.guardrails.maxDataAgeSeconds)
      .sort((a, b) => b.observedAt - a.observedAt);
    if (fresh.length === 0) {
      missing.push(`dataset ${datasetId} (${dataset.slug}) has no snapshot younger than ${config.guardrails.maxDataAgeSeconds}s`);
      continue;
    }
    candidates.push({ dataset, snapshot: fresh[0] });
  }

  return { candidates, missing };
}

export async function buySnapshot(
  config: AgentConfig,
  candidate: Candidate,
): Promise<{ purchase: DataPurchase; payload: Record<string, unknown> }> {
  const quoteResponse = await fetch(`${config.appBaseUrl}/api/quote/${candidate.snapshot.id}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!quoteResponse.ok) throw new Error(`quote ${candidate.snapshot.id} failed: HTTP ${quoteResponse.status}`);
  const quote = (await quoteResponse.json()) as Quote;

  const priceUsd = Number(quote.priceUsd);
  if (!Number.isFinite(priceUsd)) throw new Error(`quote ${quote.snapshotId} returned a non-numeric price`);
  if (priceUsd > config.guardrails.maxDataUsdPerSnapshot) {
    throw new Error(
      `quote ${quote.snapshotId} costs ${quote.priceUsd} ${quote.asset.symbol}, above the ${config.guardrails.maxDataUsdPerSnapshot} cap`,
    );
  }

  const maxAtomic = BigInt(Math.round(config.guardrails.maxDataUsdPerSnapshot * 10 ** quote.asset.decimals));
  const bundle = buyerBundle(config, maxAtomic);
  const result = await buyWithX402(quote.payUrl, bundle, { network: config.network });

  if (!result.ok || !result.receipt?.success) {
    const detail =
      typeof result.body === "object" && result.body !== null && "error" in result.body
        ? String((result.body as { error?: unknown }).error)
        : JSON.stringify(result.body).slice(0, 300);
    throw new Error(`x402 purchase of snapshot ${quote.snapshotId} failed (HTTP ${result.status})${detail ? `: ${detail}` : ""}`);
  }

  const body = result.body as PaidBody | null;
  if (!body?.payload) throw new Error(`x402 purchase of snapshot ${quote.snapshotId} returned no payload`);

  const purchase: DataPurchase = {
    datasetId: quote.datasetId,
    datasetSlug: candidate.dataset.slug,
    snapshotId: quote.snapshotId,
    ageSeconds: quote.ageSeconds,
    priceUsd: quote.priceUsd,
    priceAtomic: quote.priceAtomic,
    asset: quote.asset.symbol,
    transactionId: result.receipt.transactionId,
    hashscanUrl: result.receipt.hashscanUrl,
    payloadHash: quote.payloadHash,
    observedAt: quote.observedAt,
  };

  return { purchase, payload: body.payload };
}

export function summarizeSignals(payloads: Array<{ datasetSlug: string; payload: Record<string, unknown> }>): Signals {
  const signals: Signals = {};

  for (const { datasetSlug, payload } of payloads) {
    const source = String(payload.source ?? "");
    if (source === "chainlink" || datasetSlug.includes("eth-usd")) {
      const answer = BigInt(String(payload.answer ?? "0"));
      const decimals = Number(payload.decimals ?? 8);
      signals.ethUsd = {
        price: Number(answer) / 10 ** decimals,
        updatedAt: Number(payload.updatedAt ?? 0),
        roundId: String(payload.roundId ?? ""),
      };
    } else if (source === "polymarket") {
      const outcomes = Array.isArray(payload.outcomes) ? payload.outcomes.map(String) : [];
      const prices = Array.isArray(payload.outcomePrices) ? payload.outcomePrices.map(String) : [];
      const yesIndex = Math.max(0, outcomes.findIndex((outcome) => outcome.toLowerCase() === "yes"));
      signals.polymarket = {
        question: String(payload.question ?? ""),
        outcomes,
        outcomePrices: prices,
        yesPrice: Number(prices[yesIndex] ?? "0.5"),
        volume24hr: Number(payload.volume24hr ?? 0),
        endDate: String(payload.endDate ?? ""),
        conditionId: String(payload.conditionId ?? ""),
      };
    } else if (source === "coingecko" || datasetSlug.includes("hbar")) {
      signals.hbarUsd = {
        price: Number(payload.usd ?? 0),
        updatedAt: Number(payload.lastUpdatedAt ?? 0),
      };
    } else if (source === "arbgas") {
      const values = Array.isArray(payload.pricesWei) ? payload.pricesWei.map(String) : [];
      signals.arbGas = { l2TxWei: values[0] ?? "0", l1UnitWei: values[1] ?? "0" };
    }
  }

  return signals;
}

export async function perceive(config: AgentConfig): Promise<Perception> {
  const state = await fetchMarketState(config);
  const { candidates, missing } = selectCandidates(state, config);
  const purchases: DataPurchase[] = [];
  const payloads: Array<{ datasetSlug: string; payload: Record<string, unknown> }> = [];
  let dataSpendUsd = 0;

  for (const candidate of candidates) {
    if (dataSpendUsd + Number(candidate.snapshot.price) > config.guardrails.maxDataUsdPerCycle) {
      missing.push(`cycle data budget would be exceeded by dataset ${candidate.dataset.id}`);
      continue;
    }
    try {
      const { purchase, payload } = await buySnapshot(config, candidate);
      purchases.push(purchase);
      payloads.push({ datasetSlug: candidate.dataset.slug, payload });
      dataSpendUsd += Number(purchase.priceUsd);
    } catch (error) {
      missing.push(`${candidate.dataset.slug}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    purchases,
    signals: summarizeSignals(payloads),
    dataSpendUsd,
    missing,
  };
}
