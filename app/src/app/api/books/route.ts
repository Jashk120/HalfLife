import { NextResponse } from "next/server";

import { formatAmount, hashscanTxUrl, mirrorTxUrl, readConfig } from "@halflife/core";
import { listLedger } from "@halflife/core/server";

import { jsonError, noStore } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const config = readConfig();
    const url = new URL(request.url);
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? "25") || 25));
    const snapshotId = url.searchParams.get("snapshotId") ?? undefined;
    const buyer = url.searchParams.get("buyer") ?? undefined;
    const datasetId = url.searchParams.get("datasetId") ?? undefined;

    const entries = await listLedger({ limit, snapshotId, payer: buyer, datasetId }, config);
    const purchases = entries.map((entry) => ({
      id: entry.id,
      snapshotId: entry.snapshotId,
      datasetId: entry.datasetId,
      buyer: entry.payer,
      age: entry.age,
      price: formatAmount(BigInt(entry.price), config.asset.decimals),
      priceAtomic: entry.price,
      asset: config.asset.symbol,
      network: entry.network,
      transactionId: entry.transactionId,
      hashscanUrl: hashscanTxUrl(entry.network, entry.transactionId),
      mirrorNodeUrl: mirrorTxUrl(entry.network, entry.transactionId),
      quoteAt: entry.quoteAt,
      paidAt: entry.createdAt,
      payloadHash: entry.payloadHash,
    }));
    return noStore(NextResponse.json({ count: purchases.length, purchases }));
  } catch (error) {
    return jsonError(error);
  }
}
