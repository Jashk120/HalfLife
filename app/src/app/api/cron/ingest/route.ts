import { NextResponse } from "next/server";

import { readConfig } from "@halflife/core";
import { ensureSeeded, ingestDataset, listDatasets } from "@halflife/core/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const DEMO_DATASETS = new Set(["1", "2", "3", "4"]);

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return true;
  return request.headers.get("authorization") === `Bearer ${secret}`;
}

async function sweep(): Promise<Response> {
  const config = readConfig();
  await ensureSeeded(config);
  const datasets = (await listDatasets(config)).filter((dataset) => dataset.active && DEMO_DATASETS.has(dataset.id));
  const results: Array<Record<string, unknown>> = [];
  for (const dataset of datasets) {
    try {
      const result = await ingestDataset(dataset.id, { publisher: config.seller?.accountId }, config);
      results.push({
        id: dataset.id,
        feed: result.feed,
        posted: result.posted,
        snapshotId: result.snapshotId ?? null,
        reason: result.reason ?? null,
        source: result.sourceLabel,
      });
    } catch (error) {
      results.push({
        id: dataset.id,
        feed: dataset.slug,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return NextResponse.json({ ok: true, at: new Date().toISOString(), results }, { headers: { "cache-control": "no-store" } });
}

async function handle(request: Request): Promise<Response> {
  if (!authorized(request)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  try {
    return await sweep();
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500, headers: { "cache-control": "no-store" } },
    );
  }
}

export async function GET(request: Request): Promise<Response> {
  return handle(request);
}

export async function POST(request: Request): Promise<Response> {
  return handle(request);
}
