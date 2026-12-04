import type { AssetInfo } from "./types.ts";

export const HEDERA_TESTNET_CAIP2 = "hedera:testnet";
export const HEDERA_MAINNET_CAIP2 = "hedera:mainnet";
export const HBAR_ASSET_ID = "0.0.0";
export const HEDERA_TESTNET_USDC = "0.0.429274";
export const HEDERA_MAINNET_USDC = "0.0.456858";

export function isHederaNetwork(network: string): boolean {
  return network === HEDERA_TESTNET_CAIP2 || network === HEDERA_MAINNET_CAIP2;
}

export function isTestnet(network: string): boolean {
  return network === HEDERA_TESTNET_CAIP2;
}

export function mirrorNodeUrl(network: string): string {
  return isTestnet(network)
    ? "https://testnet.mirrornode.hedera.com"
    : "https://mainnet-public.mirrornode.hedera.com";
}

export function hashscanBaseUrl(network: string): string {
  return isTestnet(network) ? "https://hashscan.io/testnet" : "https://hashscan.io/mainnet";
}

export function hashscanTxUrl(network: string, transactionId: string): string {
  return `${hashscanBaseUrl(network)}/transaction/${transactionId}`;
}

export function hashscanAccountUrl(network: string, accountId: string): string {
  return `${hashscanBaseUrl(network)}/account/${accountId}`;
}

export function hashscanTokenUrl(network: string, tokenId: string): string {
  return `${hashscanBaseUrl(network)}/token/${tokenId}`;
}

/** Convert `0.0.x@sss.nnn` to the mirror node's `0.0.x-sss-nnn` form. */
export function mirrorTransactionId(transactionId: string): string {
  const match = transactionId.match(/^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : transactionId;
}

export function mirrorTxUrl(network: string, transactionId: string): string {
  return `${mirrorNodeUrl(network)}/api/v1/transactions/${mirrorTransactionId(transactionId)}`;
}

export function explorerLabel(network: string): string {
  return isTestnet(network) ? "HashScan testnet" : "HashScan mainnet";
}

export type MirrorAccount = {
  accountId: string;
  evmAddress: string | null;
  hbarBalanceTinybar: string;
  tokens: Array<{ token_id: string; balance: number }>;
  maxAutomaticTokenAssociations: number | null;
};

/** Read an account from the public mirror node (no key required). */
export async function fetchMirrorAccount(network: string, accountId: string): Promise<MirrorAccount | null> {
  const url = `${mirrorNodeUrl(network)}/api/v1/accounts/${encodeURIComponent(accountId)}`;
  const response = await fetch(url, { cache: "no-store" });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`mirror node ${response.status} for ${accountId}`);
  const body = (await response.json()) as {
    account?: string;
    evm_address?: string;
    balance?: { balance?: number; tokens?: Array<{ token_id: string; balance: number }> };
    max_automatic_token_associations?: number;
  };
  return {
    accountId: body.account ?? accountId,
    evmAddress: body.evm_address ?? null,
    hbarBalanceTinybar: String(body.balance?.balance ?? 0),
    tokens: body.balance?.tokens ?? [],
    maxAutomaticTokenAssociations: body.max_automatic_token_associations ?? null,
  };
}

export function tokenBalance(account: MirrorAccount | null, assetId: string): bigint {
  if (!account) return 0n;
  if (assetId === HBAR_ASSET_ID) return BigInt(account.hbarBalanceTinybar);
  const entry = account.tokens.find((token) => token.token_id === assetId);
  return BigInt(entry?.balance ?? 0);
}

export type FacilitatorSupport = {
  kinds: Array<{
    x402Version: number;
    scheme: string;
    network: string;
    extra?: Record<string, unknown>;
  }>;
  extensions: string[];
  signers: Record<string, string[]>;
};

/** GET /supported from an x402 facilitator. */
export async function fetchFacilitatorSupport(facilitatorUrl: string): Promise<FacilitatorSupport> {
  const url = `${facilitatorUrl.replace(/\/$/, "")}/supported`;
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`facilitator /supported returned ${response.status}`);
  const body = (await response.json()) as FacilitatorSupport;
  if (!Array.isArray(body.kinds)) throw new Error("facilitator /supported returned no kinds");
  return body;
}

/** The fee payer the facilitator uses for a Hedera network, if advertised. */
export function facilitatorFeePayer(support: FacilitatorSupport, network: string): string | null {
  const kind = support.kinds.find(
    (entry) => entry.network === network && entry.scheme === "exact" && entry.x402Version === 2,
  );
  const fromKind = kind?.extra?.feePayer;
  if (typeof fromKind === "string" && fromKind.length > 0) return fromKind;
  const signers = support.signers["hedera:*"] ?? support.signers[network] ?? [];
  return signers[0] ?? null;
}

export function assetFromEnv(): AssetInfo {
  const id = process.env.HALFLIFE_ASSET_ID?.trim() || HEDERA_TESTNET_USDC;
  const decimals = id === HBAR_ASSET_ID ? 8 : Number(process.env.HALFLIFE_ASSET_DECIMALS ?? 6) || 6;
  const symbol = process.env.HALFLIFE_ASSET_SYMBOL?.trim() || (id === HBAR_ASSET_ID ? "HBAR" : "USDC");
  return { id, symbol, decimals };
}
