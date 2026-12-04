import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { readConfig } from "@halflife/core";
import { quoteSnapshot, readPayload } from "@halflife/core/server";

import { jsonError } from "@/lib/http";
import { getPaidDataHandler } from "@/lib/x402-server";

export const dynamic = "force-dynamic";

function parseRequest(request: NextRequest): { snapshotId: string; at?: number } {
  const url = new URL(request.url);
  const match = url.pathname.match(/\/api\/data\/(\d+)/);
  if (!match) throw new Error("snapshot id missing from path");
  const rawAt = url.searchParams.get("at");
  return {
    snapshotId: match[1],
    at: rawAt !== null && /^\d+$/.test(rawAt) ? Number(rawAt) : undefined,
  };
}

/**
 * The paid resource. Payment is verified before this handler runs, and settled
 * only after it returns a <400 response, so a stale/missing snapshot never
 * charges the buyer.
 */
async function handler(request: NextRequest): Promise<NextResponse> {
  const config = readConfig();
  const { snapshotId, at } = parseRequest(request);
  const quote = await quoteSnapshot(snapshotId, at, config, "pay");
  const { snapshot, payload } = await readPayload(snapshotId, config);

  const response = NextResponse.json({
    ok: true,
    snapshot: {
      id: snapshot.id,
      datasetId: snapshot.datasetId,
      seller: snapshot.seller,
      observedAt: snapshot.observedAt,
      age: quote.ageSeconds,
      limit: snapshot.limit,
      payloadHash: snapshot.payloadHash,
      metaBlock: snapshot.metaBlock,
    },
    quote: {
      priceAtomic: quote.priceAtomic,
      priceUsd: quote.priceUsd,
      asset: quote.asset,
      network: quote.network,
      payTo: quote.payTo,
      quoteAt: quote.quoteAt,
      quoteId: quote.quoteId,
    },
    payload,
  });

  response.headers.set("x-halflife-snapshot", snapshot.id);
  response.headers.set("x-halflife-dataset", snapshot.datasetId);
  response.headers.set("x-halflife-age", String(quote.ageSeconds));
  response.headers.set("x-halflife-quote-at", String(quote.quoteAt));
  response.headers.set("x-halflife-payload-hash", snapshot.payloadHash);
  response.headers.set("x-halflife-price", quote.priceAtomic);
  response.headers.set("cache-control", "no-store");
  return response;
}

export async function GET(request: NextRequest) {
  try {
    const config = readConfig();
    const { snapshotId, at } = parseRequest(request);
    // Validate freshness/quote before handing the request to x402 so STALE is a
    // clean 410 with no payment challenge.
    await quoteSnapshot(snapshotId, at, config, "pay");
    return await getPaidDataHandler(config, handler)(request);
  } catch (error) {
    return jsonError(error);
  }
}
