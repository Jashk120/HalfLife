import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import type { HTTPRequestContext } from "@x402/core/http";
import { readConfig, requireBuyer, type HalflifeConfig } from "@halflife/core";
import { getSnapshot, quoteSnapshot, recordPurchase } from "@halflife/core/server";
import { createHederaX402Client, type X402ClientBundle, type BuyResult } from "@halflife/core";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import { withX402, type RouteConfig } from "@x402/next";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

type TransportContext = {
  request?: { adapter?: { getUrl?: () => string } };
  responseHeaders?: Record<string, string>;
};

let resourceServer: x402ResourceServer | null = null;
let resourceKey = "";

/**
 * One resource server per process/config. `withX402` initializes it against the
 * facilitator on the first protected request.
 */
export function getResourceServer(config: HalflifeConfig): x402ResourceServer {
  const key = `${config.facilitatorUrl}|${config.network}|${config.asset.id}|${config.asset.decimals}`;
  if (resourceServer && resourceKey === key) return resourceServer;

  const facilitator = new HTTPFacilitatorClient({ url: config.facilitatorUrl });
  const scheme = new ExactHederaScheme({
    defaultAssets: {
      [config.network]: { asset: config.asset.id, decimals: config.asset.decimals },
    },
  });

  const server = new x402ResourceServer(facilitator)
    .register(config.network as `${string}:${string}`, scheme)
    .onAfterSettle(async (context) => {
      // The handler sets these headers; after settlement they are the receipt.
      try {
        const transport = context.transportContext as TransportContext | undefined;
        const url = transport?.request?.adapter?.getUrl?.() ?? "";
        const parsed = new URL(url, "http://localhost");
        const match = parsed.pathname.match(/\/api\/data\/(\d+)/);
        if (!match) return;
        const headers = transport?.responseHeaders ?? {};
        const snapshotId = headers["x-halflife-snapshot"] ?? match[1];
        const datasetId = headers["x-halflife-dataset"];
        const age = headers["x-halflife-age"];
        const payloadHash = headers["x-halflife-payload-hash"];
        const quoteAt = headers["x-halflife-quote-at"] ?? parsed.searchParams.get("at") ?? "";
        const transactionId = context.result.transaction;
        if (!datasetId || !age || !payloadHash || !transactionId) return;
        await recordPurchase(
          {
            snapshotId,
            datasetId,
            payer: context.result.payer ?? "unknown",
            age: Number(age),
            price: context.requirements.amount,
            asset: context.requirements.asset,
            network: context.requirements.network,
            transactionId,
            quoteAt: Number(quoteAt) || Math.floor(Date.now() / 1000),
            payloadHash,
          },
          readConfig(),
        );
      } catch (error) {
        // Settlement already succeeded; do not turn a ledger write into a failed purchase.
        console.error("[halflife] ledger write failed after settlement:", error);
      }
    });

  resourceServer = server;
  resourceKey = key;
  return server;
}

function parseDataRequest(url: string): { snapshotId: string; at?: number } {
  const parsed = new URL(url, "http://localhost");
  const match = parsed.pathname.match(/\/api\/data\/(\d+)/);
  if (!match) throw new Error(`not a data route: ${parsed.pathname}`);
  const rawAt = parsed.searchParams.get("at");
  const at = rawAt && /^\d+$/.test(rawAt) ? Number(rawAt) : undefined;
  return { snapshotId: match[1], at };
}

/**
 * Route config for /api/data/[snapshotId].
 *
 * Both `price` and `payTo` are dynamic per snapshot. `price` freezes on the
 * URL's `?at=` timestamp, so the exact-amount match still holds when the x402
 * client retries a few seconds later.
 */
export function dataRouteConfig(config: HalflifeConfig): RouteConfig {
  return {
    accepts: {
      scheme: "exact",
      network: config.network as `${string}:${string}`,
      maxTimeoutSeconds: 180,
      price: async (context: HTTPRequestContext) => {
        const { snapshotId, at } = parseDataRequest(context.adapter.getUrl());
        const quote = await quoteSnapshot(snapshotId, at, config, "pay");
        return { asset: config.asset.id, amount: quote.priceAtomic };
      },
      payTo: async (context: HTTPRequestContext) => {
        const { snapshotId } = parseDataRequest(context.adapter.getUrl());
        const snapshot = await getSnapshot(snapshotId, config);
        return snapshot.seller;
      },
    },
    description: "Halflife staleness-priced data snapshot (x402 exact, Hedera)",
    mimeType: "application/json",
    serviceName: "Halflife",
    tags: ["data", "staleness", "x402", "hedera"],
  };
}

let paidHandler: ((request: NextRequest) => Promise<NextResponse>) | null = null;
let paidKey = "";

export type DataHandler = (request: NextRequest) => Promise<NextResponse>;

export function getPaidDataHandler(config: HalflifeConfig, handler: DataHandler): DataHandler {
  const key = `${config.facilitatorUrl}|${config.network}|${config.asset.id}|${config.asset.decimals}`;
  if (paidHandler && paidKey === key) return paidHandler;
  const wrapped = withX402(handler, dataRouteConfig(config), getResourceServer(config));
  paidHandler = wrapped as DataHandler;
  paidKey = key;
  return paidHandler;
}

// ---------------------------------------------------------------------------
// Buyer (server-side, keyless demo)
// ---------------------------------------------------------------------------

let buyerBundle: X402ClientBundle | null = null;
let buyerKey = "";

export function getBuyerBundle(config: HalflifeConfig): X402ClientBundle {
  const buyer = requireBuyer(config);
  const key = `${config.network}|${buyer.accountId}|${config.asset.id}|${buyer.privateKey.slice(0, 10)}`;
  if (buyerBundle && buyerKey === key) return buyerBundle;
  buyerBundle = createHederaX402Client({
    network: config.network,
    accountId: buyer.accountId,
    privateKey: buyer.privateKey,
    assetId: config.asset.id,
  });
  buyerKey = key;
  return buyerBundle;
}

export type PurchaseOutcome = {
  quote: Awaited<ReturnType<typeof quoteSnapshot>>;
  result: BuyResult;
};

export async function payForSnapshot(
  config: HalflifeConfig,
  snapshotId: string,
  at?: number,
): Promise<PurchaseOutcome> {
  const quote = await quoteSnapshot(snapshotId, at, config, "quote");
  const bundle = getBuyerBundle(config);
  const result = await buyWithPayment(quote.payUrl, bundle, config);
  return { quote, result };
}

async function buyWithPayment(
  url: string,
  bundle: X402ClientBundle,
  config: HalflifeConfig,
): Promise<BuyResult> {
  // Imported lazily to keep this module free of a top-level cycle with @halflife/core.
  const { buyWithX402 } = await import("@halflife/core");
  return buyWithX402(url, bundle, { network: config.network });
}
