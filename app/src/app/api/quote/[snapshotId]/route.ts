import { NextResponse } from "next/server";

import { readConfig } from "@halflife/core";
import { quoteSnapshot } from "@halflife/core/server";

import { jsonError, noStore } from "@/lib/http";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ snapshotId: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const { snapshotId } = await params;
    const url = new URL(request.url);
    const rawAt = url.searchParams.get("at");
    const at = rawAt !== null && /^\d+$/.test(rawAt) ? Number(rawAt) : undefined;
    const quote = await quoteSnapshot(snapshotId, at, readConfig(), "quote");
    return noStore(NextResponse.json(quote));
  } catch (error) {
    return jsonError(error);
  }
}
