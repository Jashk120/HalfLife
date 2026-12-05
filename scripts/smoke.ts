/**
 * End-to-end smoke test against a running dashboard.
 *
 * 1. facilitator advertises Hedera exact
 * 2. market has a fresh snapshot
 * 3. free quote freezes an age/price
 * 4. POST /api/buy pays via x402 and delivers the payload
 * 5. the purchase appears in the ledger and on the Hedera mirror node
 *
 * Run: npm run dev   (another terminal)
 *      npm run smoke
 */
import { readConfig } from "@halflife/core";
import { mirrorNodeUrl, mirrorTransactionId } from "@halflife/core";

const config = readConfig();
const base = config.publicBaseUrl;

async function json<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${path}`, { cache: "no-store", ...init });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body: body as T };
}

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

const health = await json<{
  ok: boolean;
  facilitator: { hedera: boolean; feePayer: string | null; error: string | null };
  buyer: { accountId: string; asset: string } | null;
  seller: { accountId: string; associated: boolean } | null;
}>("/api/health");
if (health.status !== 200) fail(`/api/health returned ${health.status}`);
console.log(
  `health: facilitator hedera=${health.body.facilitator.hedera} feePayer=${health.body.facilitator.feePayer} buyer=${health.body.buyer?.accountId} (${health.body.buyer?.asset})`,
);
if (!health.body.facilitator.hedera) fail(health.body.facilitator.error ?? "facilitator does not advertise hedera exact");
if (!health.body.seller?.associated) fail("seller account is not associated with the settlement token");

const market = await json<{
  datasets: Array<{
    id: string;
    slug: string;
    active: boolean;
    snapshots: Array<{ id: string; fresh: boolean; age: number; price: string; priceAtomic: string }>;
  }>;
}>("/api/market");
if (market.status !== 200) fail(`/api/market returned ${market.status}`);
const fresh = market.body.datasets
  .filter((dataset) => dataset.active)
  .flatMap((dataset) => dataset.snapshots.map((snapshot) => ({ dataset, snapshot })))
  .filter((entry) => entry.snapshot.fresh)
  .sort((a, b) => Number(a.snapshot.priceAtomic) - Number(b.snapshot.priceAtomic));
if (fresh.length === 0) fail("no fresh snapshots; run npm run ingest");
const target = fresh[0];
console.log(
  `market: ${market.body.datasets.length} datasets; buying #${target.snapshot.id} ${target.dataset.slug} age=${target.snapshot.age}s price=${target.snapshot.price}`,
);

const quote = await json<{
  priceAtomic: string;
  priceUsd: string;
  quoteAt: number;
  payUrl: string;
  payTo: string;
  feePayer: string | null;
}>("/api/quote/" + target.snapshot.id);
if (quote.status !== 200) fail(`/api/quote returned ${quote.status}: ${JSON.stringify(quote.body)}`);
console.log(
  `quote: ${quote.body.priceUsd} ${config.asset.symbol} at=${quote.body.quoteAt} payTo=${quote.body.payTo} feePayer=${quote.body.feePayer}`,
);
console.log(`payUrl: ${quote.body.payUrl}`);

const buy = await json<{
  ok: boolean;
  error?: string;
  paid?: string;
  quoted?: string;
  age?: string;
  transactionId?: string;
  payer?: string | null;
  hashscanUrl?: string | null;
  payloadHash?: string;
  steps?: Array<{ step: string; ok: boolean; detail?: string }>;
}>("/api/buy", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ snapshotId: target.snapshot.id }),
});
if (buy.status !== 200 || !buy.body.ok) {
  fail(`/api/buy returned ${buy.status}: ${JSON.stringify(buy.body)}`);
}
console.log(`buy: quoted=${buy.body.quoted} paid=${buy.body.paid} age=${buy.body.age}s`);
for (const step of buy.body.steps ?? []) {
  console.log(`  ${step.ok ? "✓" : "✗"} ${step.step}${step.detail ? ` — ${step.detail}` : ""}`);
}
if (!buy.body.transactionId) fail("no Hedera transaction id in receipt");
console.log(`settled: tx=${buy.body.transactionId} payer=${buy.body.payer}`);
console.log(`hashscan: ${buy.body.hashscanUrl}`);

const mirrorUrl = `${mirrorNodeUrl(config.network)}/api/v1/transactions/${mirrorTransactionId(buy.body.transactionId)}`;
let mirrorOk = false;
for (let attempt = 0; attempt < 15; attempt++) {
  const mirrorTx = await fetch(mirrorUrl, { cache: "no-store" });
  if (mirrorTx.ok) {
    const body = (await mirrorTx.json()) as { transactions?: Array<{ result?: string }> };
    mirrorOk = body.transactions?.[0]?.result === "SUCCESS";
    if (mirrorOk) break;
  }
  await new Promise((resolve) => setTimeout(resolve, 2_000));
}
if (!mirrorOk) fail(`mirror node did not confirm ${buy.body.transactionId} within 30s (${mirrorUrl})`);
console.log("mirror node: transaction confirmed SUCCESS");

const books = await json<{ purchases: Array<{ transactionId: string; snapshotId: string; price: string }> }>(
  "/api/books?limit=10",
);
if (books.status !== 200) fail(`/api/books returned ${books.status}`);
const row = books.body.purchases.find((entry) => entry.transactionId === buy.body.transactionId);
if (!row) fail("purchase is missing from the ledger");
console.log(`ledger: ${books.body.purchases.length} recent purchase(s); latest #${row.snapshotId} ${row.price} ${config.asset.symbol}`);

console.log("\nSMOKE OK — x402 quote → 402 → Hedera settlement → delivery → ledger");
