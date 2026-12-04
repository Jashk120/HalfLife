import { NextResponse } from "next/server";

import { readConfig } from "@halflife/core";
import { ingestDataset } from "@halflife/core/server";

import { jsonError, noStore } from "@/lib/http";

export const dynamic = "force-dynamic";

function authorized(request: Request): boolean {
  const token = process.env.HALFLIFE_SELLER_ADMIN_TOKEN?.trim();
  if (!token) return true;
  return request.headers.get("authorization") === `Bearer ${token}`;
}

export async function POST(request: Request) {
  if (!authorized(request)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  try {
    const config = readConfig();
    const body = (await request.json()) as { datasetId?: string; force?: boolean };
    if (!body.datasetId) {
      return NextResponse.json({ ok: false, error: "datasetId is required" }, { status: 400 });
    }
    const result = await ingestDataset(
      String(body.datasetId),
      { force: Boolean(body.force), publisher: config.seller?.accountId },
      config,
    );
    return noStore(NextResponse.json({ ok: true, ...result }));
  } catch (error) {
    return jsonError(error);
  }
}
