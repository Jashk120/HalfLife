import { NextResponse } from "next/server";

import { formatAmount, readConfig } from "@halflife/core";
import { sellerView } from "@halflife/core/server";

import { jsonError, noStore } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const config = readConfig();
    const views = await sellerView(config);
    const sellers = views.map(({ dataset, latest, freshCount }) => ({
      datasetId: dataset.id,
      slug: dataset.slug,
      name: dataset.name,
      symbol: dataset.symbol,
      source: dataset.source,
      feedUrl: dataset.feedUrl,
      payee: dataset.payee,
      publisher: dataset.publisher,
      active: dataset.active,
      maxAge: dataset.maxAge,
      curve: {
        p0: formatAmount(dataset.curve.p0, config.asset.decimals),
        floor: formatAmount(dataset.curve.floor, config.asset.decimals),
        aMax: Number(dataset.curve.aMax),
        halfLife: Number(dataset.curve.halfLife),
        halving: dataset.curve.halving,
      },
      freshCount,
      latest: latest
        ? {
            id: latest.id,
            age: latest.age,
            price: formatAmount(latest.price, config.asset.decimals),
            priceAtomic: latest.price.toString(),
            fresh: latest.fresh,
            observedAt: latest.observedAt,
            payloadHash: latest.payloadHash,
          }
        : null,
    }));
    return noStore(
      NextResponse.json({
        count: sellers.length,
        seller: config.seller?.accountId ?? null,
        asset: config.asset,
        network: config.network,
        sellers,
      }),
    );
  } catch (error) {
    return jsonError(error);
  }
}
