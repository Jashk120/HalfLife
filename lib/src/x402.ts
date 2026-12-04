import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from "@x402/core/http";
import { wrapFetchWithPayment, x402HTTPClient } from "@x402/fetch";
import { createClientHederaSigner, ExactHederaScheme, PrivateKey } from "@x402/hedera";

import { hashscanTxUrl, mirrorTxUrl } from "./hedera.ts";
import type { PaymentChallenge, PurchaseReceipt } from "./types.ts";

export type X402ClientConfig = {
  network: string;
  accountId: string;
  privateKey: string;
  /** Asset allowed by the client spend controls. */
  assetId: string;
  /** Optional atomic per-payment cap. Omit for the caller's own guard only. */
  maxAmountPerPayment?: string;
};

export type X402ClientBundle = {
  client: x402Client;
  httpClient: x402HTTPClient;
  fetchWithPayment: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>;
};

function normalizePrivateKey(raw: string): string {
  const value = raw.trim();
  return value.startsWith("0x") ? value : `0x${value}`;
}

/**
 * Build an x402 v2 client that pays with the Hedera `exact` scheme.
 *
 * The private key is an ECDSA key (0x-prefixed). Import Hiero primitives from
 * `@x402/hedera` (not `@hiero-ledger/sdk`) so a single SDK instance is used.
 */
export function createHederaX402Client(config: X402ClientConfig): X402ClientBundle {
  const signer = createClientHederaSigner(
    config.accountId,
    PrivateKey.fromStringECDSA(normalizePrivateKey(config.privateKey)),
    { network: config.network },
  );

  const client = x402Client.fromConfig({
    schemes: [{ network: "hedera:*" as `${string}:${string}`, client: new ExactHederaScheme(signer) }],
    spendControls: {
      // The demo's own guard enforces USD caps; disable the SDK's $1 default.
      maxAmountPerPayment: config.maxAmountPerPayment ?? false,
      allowedAssets: [{ network: config.network as `${string}:${string}`, asset: config.assetId }],
    },
  });

  const httpClient = new x402HTTPClient(client);
  const fetchWithPayment = wrapFetchWithPayment(fetch, client);
  return { client, httpClient, fetchWithPayment };
}

/** Decode the `PAYMENT-REQUIRED` header from a 402 response. */
export function readPaymentChallenge(response: Response): PaymentChallenge[] | null {
  const header = response.headers.get("PAYMENT-REQUIRED") ?? response.headers.get("X-PAYMENT-REQUIRED");
  if (!header) return null;
  try {
    const decoded = decodePaymentRequiredHeader(header) as {
      accepts?: PaymentChallenge[];
    };
    return decoded.accepts ?? null;
  } catch {
    return null;
  }
}

/** Decode a `PAYMENT-RESPONSE` header into a receipt. */
export function readPurchaseReceipt(response: Response, network: string): PurchaseReceipt | null {
  const header = response.headers.get("PAYMENT-RESPONSE") ?? response.headers.get("X-PAYMENT-RESPONSE");
  if (!header) return null;
  try {
    const decoded = decodePaymentResponseHeader(header) as {
      success?: boolean;
      transaction?: string;
      transactionId?: string;
      network?: string;
      payer?: string;
      amount?: string;
      asset?: string;
      extra?: Record<string, unknown>;
    };
    const transactionId = decoded.transactionId ?? decoded.transaction ?? "";
    const settledNetwork = decoded.network ?? network;
    const extra = (decoded.extra ?? {}) as { asset?: string; payTo?: string; amount?: string };
    return {
      success: Boolean(decoded.success),
      transactionId,
      network: settledNetwork,
      payer: decoded.payer ?? null,
      amount: decoded.amount ?? extra.amount ?? "",
      asset: decoded.asset ?? extra.asset ?? "",
      payTo: extra.payTo ?? "",
      hashscanUrl: transactionId ? hashscanTxUrl(settledNetwork, transactionId) : null,
      mirrorNodeUrl: transactionId ? mirrorTxUrl(settledNetwork, transactionId) : null,
    };
  } catch {
    return null;
  }
}

export type BuyResult = {
  ok: boolean;
  status: number;
  challenge: PaymentChallenge[] | null;
  receipt: PurchaseReceipt | null;
  body: unknown;
};

/**
 * Fetch an x402-protected URL and pay for it with the configured Hedera client.
 *
 * A free preflight captures the raw 402 challenge for the UI; the SDK then
 * performs its own 402 -> sign -> retry cycle. The quote URL must be stable
 * (`?at=<unix>`), otherwise the price would move between the two requests and
 * the exact-amount match would fail.
 */
export async function buyWithX402(
  url: string,
  bundle: X402ClientBundle,
  opts: { network: string },
): Promise<BuyResult> {
  const unpaid = await fetch(url, { cache: "no-store" });
  if (unpaid.status !== 402) {
    return {
      ok: unpaid.ok,
      status: unpaid.status,
      challenge: null,
      receipt: null,
      body: await safeBody(unpaid),
    };
  }

  const challenge = readPaymentChallenge(unpaid);
  const paid = await bundle.fetchWithPayment(url, { cache: "no-store" });
  const receipt = readPurchaseReceipt(paid, opts.network);
  return {
    ok: paid.ok,
    status: paid.status,
    challenge,
    receipt,
    body: await safeBody(paid),
  };
}

async function safeBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}
