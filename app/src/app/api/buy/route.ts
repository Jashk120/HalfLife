import { NextResponse } from "next/server";

import { parseAmount, readConfig } from "@halflife/core";

import { purchaseSnapshot } from "@/lib/buy";
import { jsonError, noStore } from "@/lib/http";

export const dynamic = "force-dynamic";

type Body = { snapshotId?: string | number; maxPriceUsd?: string; maxPrice?: string };

export async function POST(request: Request) {
  try {
    const config = readConfig();
    let body: Body;
    try {
      body = (await request.json()) as Body;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid JSON body" }, { status: 400 });
    }
    if (body.snapshotId === undefined) {
      return NextResponse.json({ ok: false, error: "snapshotId is required" }, { status: 400 });
    }
    const maxPriceRaw = body.maxPriceUsd ?? body.maxPrice;
    const maxPriceAtomic =
      maxPriceRaw === undefined ? undefined : parseAmount(maxPriceRaw, config.asset.decimals);
    const result = await purchaseSnapshot(String(body.snapshotId), { maxPriceAtomic });
    return noStore(NextResponse.json(result));
  } catch (error) {
    return jsonError(error);
  }
}
