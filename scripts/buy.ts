/**
 * Agent-native x402 purchase: this script does NOT use the app's /api/buy route.
 * It requests a free quote, then pays the x402-protected snapshot URL directly
 * with the buyer's Hedera key, exactly like an autonomous agent would.
 *
 * Run: npm run buy -- <snapshotId>
 */
import { formatAmount, readConfig, requireBuyer } from "@halflife/core";
import { buyWithX402, createHederaX402Client } from "@halflife/core";

const id = process.argv[2];
if (!id || !/^\d+$/.test(id)) {
  console.error("usage: tsx scripts/buy.ts <snapshotId>");
  process.exit(1);
}

const config = readConfig();
const buyer = requireBuyer(config);
const base = config.publicBaseUrl;

const quoteResponse = await fetch(`${base}/api/quote/${id}`, { cache: "no-store" });
const quoteBody = (await quoteResponse.json()) as Record<string, unknown> & { error?: string };
if (!quoteResponse.ok) {
  console.error(`quote ${quoteResponse.status}: ${quoteBody.error ?? "failed"}`);
  process.exit(1);
}

console.log(
  `quote #${id}: age=${quoteBody.ageSeconds}s price=${quoteBody.priceUsd} ${config.asset.symbol} payTo=${quoteBody.payTo}`,
);
console.log(`challenge URL: ${quoteBody.payUrl}`);

const bundle = createHederaX402Client({
  network: config.network,
  accountId: buyer.accountId,
  privateKey: buyer.privateKey,
  assetId: config.asset.id,
});
const result = await buyWithX402(String(quoteBody.payUrl), bundle, { network: config.network });

if (!result.ok) {
  console.error(`purchase failed: HTTP ${result.status}`, result.body);
  process.exit(1);
}
const challenge = result.challenge?.[0];
if (challenge) {
  console.log(`402 accepts: scheme=${challenge.scheme} network=${challenge.network} amount=${challenge.amount} asset=${challenge.asset}`);
}
const receipt = result.receipt;
if (!receipt) {
  console.error("no PAYMENT-RESPONSE header — settlement was not confirmed");
  process.exit(1);
}
console.log(`settled: tx=${receipt.transactionId} payer=${receipt.payer} amount=${receipt.amount || quoteBody.priceAtomic}`);
console.log(`hashscan: ${receipt.hashscanUrl}`);
const body = result.body as { payload?: unknown; snapshot?: { payloadHash?: string } };
console.log(`delivered payloadHash=${body.snapshot?.payloadHash ?? "unknown"}`);
console.log(JSON.stringify(body.payload, null, 2).slice(0, 1200));

// Touch the guard formatting so the buyer's balance units are visible in the log.
console.log(`buyer ${buyer.accountId} spent ${formatAmount(BigInt(receipt.amount || String(quoteBody.priceAtomic)), config.asset.decimals)} ${config.asset.symbol}`);
