import { NextResponse } from "next/server";

import { formatAmount, parseAmount, readConfig } from "@halflife/core";
import { registerDataset } from "@halflife/core/server";
import type { Curve } from "@halflife/core";

import { jsonError, noStore } from "@/lib/http";

export const dynamic = "force-dynamic";

type Body = {
  name?: string;
  symbol?: string;
  schema?: string;
  source?: string;
  feedUrl?: string;
  p0?: string;
  floor?: string;
  aMax?: number;
  halfLife?: number;
  halving?: boolean;
  maxAge?: number;
};

function authorized(request: Request): boolean {
  const token = process.env.HALFLIFE_SELLER_ADMIN_TOKEN?.trim();
  if (!token) return true; // demo default; set the token before exposing publicly
  return request.headers.get("authorization") === `Bearer ${token}`;
}

export async function POST(request: Request) {
  if (!authorized(request)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  try {
    const config = readConfig();
    let body: Body;
    try {
      body = (await request.json()) as Body;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid JSON body" }, { status: 400 });
    }
    const name = body.name?.trim();
    const symbol = body.symbol?.trim();
    const feedUrl = body.feedUrl?.trim();
    if (!name || !symbol || !feedUrl) {
      return NextResponse.json({ ok: false, error: "name, symbol, and feedUrl are required" }, { status: 400 });
    }

    const decimals = config.asset.decimals;
    const p0 = parseAmount(body.p0 ?? "1.00", decimals);
    const floor = parseAmount(body.floor ?? "0.05", decimals);
    const curve: Curve = {
      p0,
      floor,
      aMax: BigInt(Math.trunc(body.aMax ?? 86_400)),
      halfLife: BigInt(Math.trunc(body.halfLife ?? 3_600)),
      halving: body.halving ?? false,
    };
    if (curve.floor > curve.p0) throw new Error("floor must not exceed p0");
    if ((body.maxAge ?? 3_600) <= 0) throw new Error("maxAge must be positive");

    const dataset = await registerDataset(
      {
        name,
        symbol,
        schema: body.schema,
        source: body.source ?? (feedUrl.includes("finance.yahoo.com") ? "yahoo" : "http"),
        feedUrl,
        curve,
        maxAge: Math.trunc(body.maxAge ?? 3_600),
      },
      config,
    );
    return noStore(
      NextResponse.json({
        ok: true,
        dataset: {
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
            p0: formatAmount(dataset.curve.p0, decimals),
            floor: formatAmount(dataset.curve.floor, decimals),
            aMax: Number(dataset.curve.aMax),
            halfLife: Number(dataset.curve.halfLife),
            halving: dataset.curve.halving,
          },
          demand: {
            baseline: dataset.demand.baseline.toString(),
            k: dataset.demand.k.toString(),
            maxMult: dataset.demand.maxMult.toString(),
          },
        },
      }),
    );
  } catch (error) {
    return jsonError(error);
  }
}
