import { formatAmount, readConfig, requireBuyer } from "@halflife/core";
import { HalflifeError } from "@halflife/core/server";
import { checkBuy, listLedger, quoteSnapshot, recordPurchase } from "@halflife/core/server";

import { payForSnapshot } from "./x402-server";

export type Step = { step: string; ok: boolean; detail?: string };

export type PurchaseResult = {
  ok: true;
  snapshotId: string;
  datasetId: string;
  feed: string;
  age: string;
  quoted: string;
  paid: string;
  asset: string;
  network: string;
  payTo: string;
  payer: string | null;
  transactionId: string;
  hashscanUrl: string | null;
  mirrorNodeUrl: string | null;
  payloadHash: string;
  payload: unknown;
  quoteAt: number;
  challenge: Awaited<ReturnType<typeof payForSnapshot>>["result"]["challenge"];
  steps: Step[];
};

/**
 * Server-side buyer used by the dashboard and the agent.
 * Quotes, enforces the demo guard, pays the x402 URL with the buyer key, and
 * confirms the ledger row written by the settlement hook.
 */
export async function purchaseSnapshot(
  snapshotId: string,
  opts: { maxPriceAtomic?: bigint } = {},
): Promise<PurchaseResult> {
  const config = readConfig();
  const buyer = requireBuyer(config);
  const quote = await quoteSnapshot(snapshotId, undefined, config, "quote");

  if (opts.maxPriceAtomic !== undefined && BigInt(quote.priceAtomic) > opts.maxPriceAtomic) {
    throw new HalflifeError(
      409,
      "PRICE_TOO_HIGH",
      `quoted ${quote.priceUsd} exceeds the ${formatAmount(opts.maxPriceAtomic, config.asset.decimals)} cap`,
      { quoted: quote.priceUsd, cap: formatAmount(opts.maxPriceAtomic, config.asset.decimals) },
    );
  }

  const guard = await checkBuy(quote.datasetId, BigInt(quote.priceAtomic), config);
  if (!guard.ok) throw new HalflifeError(guard.status, guard.code, guard.message);

  const steps: Step[] = [
    { step: "quote", ok: true, detail: `${quote.priceUsd} ${config.asset.symbol} at age ${quote.ageSeconds}s` },
  ];

  const { result } = await payForSnapshot(config, snapshotId, quote.quoteAt);
  if (result.challenge?.[0]) {
    const challenge = result.challenge[0];
    steps.push({
      step: "402 challenge",
      ok: true,
      detail: `${challenge.scheme} ${challenge.network} ${challenge.amount} atomic → ${challenge.payTo}`,
    });
  }
  if (!result.ok || !result.receipt) {
    const detail =
      typeof result.body === "object" && result.body !== null && "error" in result.body
        ? String((result.body as { error?: unknown }).error)
        : JSON.stringify(result.body).slice(0, 300);
    throw new HalflifeError(
      result.status === 402 ? 402 : 502,
      "PAYMENT_FAILED",
      `x402 payment failed (HTTP ${result.status})${detail ? `: ${detail}` : ""}`,
    );
  }

  const receipt = result.receipt;
  steps.push({
    step: "hedera settlement",
    ok: receipt.success,
    detail: receipt.transactionId ? `${receipt.transactionId} · payer ${receipt.payer ?? "?"}` : "no transaction id",
  });

  const body = result.body as {
    payload?: unknown;
    snapshot?: { payloadHash?: string };
  } | null;
  const payloadHash = body?.snapshot?.payloadHash ?? quote.payloadHash;
  steps.push({ step: "delivered", ok: true, detail: `payload ${payloadHash.slice(0, 12)}…` });

  let ledger = (await listLedger({ snapshotId, limit: 10 }, config)).find(
    (entry) => entry.transactionId === receipt.transactionId,
  );
  if (!ledger) {
    // Defensive fallback if the serverless process lost the in-memory hook context.
    ledger = await recordPurchase(
      {
        snapshotId,
        datasetId: quote.datasetId,
        payer: receipt.payer ?? buyer.accountId,
        age: quote.ageSeconds,
        price: receipt.amount || quote.priceAtomic,
        asset: receipt.asset || config.asset.id,
        network: receipt.network || config.network,
        transactionId: receipt.transactionId,
        quoteAt: quote.quoteAt,
        payloadHash,
      },
      config,
    );
  }

  return {
    ok: true,
    snapshotId,
    datasetId: quote.datasetId,
    feed: quote.feed,
    age: String(quote.ageSeconds),
    quoted: quote.priceUsd,
    paid: formatAmount(BigInt(ledger.price), config.asset.decimals),
    asset: config.asset.symbol,
    network: config.network,
    payTo: quote.payTo,
    payer: receipt.payer ?? ledger.payer,
    transactionId: receipt.transactionId,
    hashscanUrl: receipt.hashscanUrl,
    mirrorNodeUrl: receipt.mirrorNodeUrl,
    payloadHash,
    payload: body?.payload ?? null,
    quoteAt: quote.quoteAt,
    challenge: result.challenge,
    steps,
  };
}
