import { NextResponse } from "next/server";

import { readConfig } from "@halflife/core";
import { marketState } from "@halflife/core/server";
import { HalflifeError } from "@halflife/core/server";

import { purchaseSnapshot } from "@/lib/buy";
import { jsonError } from "@/lib/http";
import { OpencodeClient, extractJson } from "@/lib/opencode";

export const dynamic = "force-dynamic";

type Plan = {
  action: "buy" | "wait" | "refuse";
  snapshotId?: string;
  maxPrice?: string;
  reason: string;
};

const SYSTEM = `You are Halflife's purchasing agent. Halflife sells data priced by STALENESS:
fresher data costs more, staler data costs less, per a public decay curve. Payment is x402
on Hedera: the buyer signs a Hedera transfer for the exact quoted amount, the facilitator
pays gas, and the payload is delivered only after settlement.

You receive the live market as JSON: datasets (curve parameters) and snapshots
(id, datasetId, age in seconds, price in the settlement asset, fresh flag, limit in seconds).
Decide whether to buy exactly one snapshot, choosing on value-for-money for a buyer who
wants the freshest data at a fair price.

Respond with ONLY a JSON object, no prose, no markdown:
{"action":"buy"|"wait"|"refuse","snapshotId":"<id>","maxPrice":"<decimal, e.g. 1.25>","reason":"<one sentence>"}

Rules:
- Only pick snapshots where fresh is true.
- maxPrice must be >= the snapshot's displayed price (a slippage cap). Add a small margin.
- If no snapshot is fresh, use action "wait" and omit snapshotId.
- Prefer a good blend of recency and price; explain the tradeoff in one sentence.`;

export async function POST(request: Request) {
  try {
    const config = readConfig();
    let question = "Buy me the freshest data at a fair price.";
    try {
      const body = (await request.json()) as { question?: string };
      if (body.question) question = body.question;
    } catch {
      // default question is fine
    }

    const client = new OpencodeClient();
    if (!(await client.health())) {
      return NextResponse.json(
        { ok: false, error: "opencode server not reachable. Start it with: opencode serve --port 4096" },
        { status: 503 },
      );
    }

    const state = await marketState(config);
    const marketForModel = {
      network: state.network,
      asset: state.asset,
      facilitator: state.facilitatorUrl,
      feePayer: state.feePayer,
      datasets: state.datasets.map((dataset) => ({
        id: dataset.id,
        feed: dataset.slug,
        name: dataset.name,
        maxAgeSeconds: dataset.maxAge,
        curve: dataset.curve,
        snapshots: dataset.snapshots.map((snapshot) => ({
          id: snapshot.id,
          age: snapshot.age,
          price: snapshot.price,
          fresh: snapshot.fresh,
          limit: snapshot.limit,
        })),
      })),
    };
    const prompt = `BUYER QUESTION: ${question}\n\nLIVE MARKET:\n${JSON.stringify(marketForModel, null, 2)}`;

    let raw: string;
    try {
      const answer = await client.ask(prompt, {
        system: SYSTEM,
        agent: process.env.OPENCODE_AGENT ?? "general",
      });
      raw = answer.text;
    } catch (error) {
      return NextResponse.json(
        { ok: false, error: error instanceof Error ? error.message : "LLM call failed" },
        { status: 502 },
      );
    }

    const plan = extractJson<Plan>(raw);
    if (!plan || !plan.action) {
      return NextResponse.json(
        { ok: false, error: "model did not return a usable plan", raw: raw.slice(0, 400) },
        { status: 422 },
      );
    }
    if (plan.action !== "buy" || !plan.snapshotId) {
      return NextResponse.json({ ok: true, executed: false, plan, market: marketForModel });
    }

    let maxPriceAtomic: bigint | undefined;
    if (plan.maxPrice !== undefined) {
      const parsed = Number(plan.maxPrice);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new HalflifeError(422, "BAD_PLAN", `model returned an invalid maxPrice: ${plan.maxPrice}`);
      }
      maxPriceAtomic = BigInt(Math.round(parsed * 10 ** config.asset.decimals));
    }
    const receipt = await purchaseSnapshot(String(plan.snapshotId), { maxPriceAtomic });
    return NextResponse.json({ ok: true, executed: true, plan, receipt });
  } catch (error) {
    if (error instanceof HalflifeError) {
      return NextResponse.json(
        { ok: false, executed: false, error: error.message, code: error.code },
        { status: error.status },
      );
    }
    return jsonError(error);
  }
}
