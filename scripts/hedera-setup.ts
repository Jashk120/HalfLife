/**
 * One-time Hedera testnet setup for Halflife.
 *
 * Creates:
 *   - a buyer account (the dashboard's server-side payer)
 *   - a seller account (x402 payTo / publisher)
 *   - a 6-decimal HTS USD token ("HLFUSD") and mints a balance to the buyer
 *
 * Idempotent: existing HALFLIFE_BUYER_* / HALFLIFE_SELLER_* / HALFLIFE_ASSET_ID
 * values in .env.local are reused. Pass --reset to create fresh accounts/token.
 *
 * Run: npm run setup
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  AccountCreateTransaction,
  AccountId,
  AccountInfoQuery,
  Client,
  Hbar,
  PrivateKey,
  TokenCreateTransaction,
  TokenId,
  TokenType,
  TransferTransaction,
} from "@hiero-ledger/sdk";

import { findRepoRoot, loadHalflifeEnv } from "@halflife/core";

const ENV_PATH = join(findRepoRoot(), ".env.local");
const RESET = process.argv.includes("--reset");
const INITIAL_HBAR = Number(process.env.HALFLIFE_SETUP_HBAR ?? "25");
const TOKEN_SUPPLY = 100_000_000_000_000; // 100,000,000.000000 HLFUSD
const BUYER_TOKENS = 10_000_000_000; // 10,000.000000 HLFUSD
const TOKEN_SYMBOL = "HLFUSD";
const TOKEN_DECIMALS = 6;

type EnvMap = Record<string, string>;

function readEnv(path: string): EnvMap {
  if (!existsSync(path)) return {};
  const map: EnvMap = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const index = line.indexOf("=");
    if (index <= 0) continue;
    map[line.slice(0, index)] = line.slice(index + 1);
  }
  return map;
}

function writeEnv(path: string, map: EnvMap): void {
  const keys = Object.keys(map);
  const content = keys.map((key) => `${key}=${map[key]}`).join("\n") + "\n";
  writeFileSync(path, content, { mode: 0o600 });
}

function newKey(): { key: PrivateKey; hex: string } {
  const key = PrivateKey.generateECDSA();
  return { key, hex: `0x${key.toStringRaw()}` };
}

async function createAccount(
  client: Client,
  operatorId: AccountId,
  operatorKey: PrivateKey,
  label: string,
): Promise<{ accountId: string; keyHex: string }> {
  const { key, hex } = newKey();
  const transaction = await new AccountCreateTransaction()
    .setKey(key.publicKey)
    .setInitialBalance(new Hbar(INITIAL_HBAR))
    .setMaxAutomaticTokenAssociations(-1)
    .setAccountMemo(`halflife ${label}`)
    .freezeWith(client);
  const signed = await transaction.sign(operatorKey);
  const response = await signed.execute(client);
  const receipt = await response.getReceipt(client);
  if (!receipt.accountId) throw new Error(`account creation for ${label} returned no account id`);
  return { accountId: receipt.accountId.toString(), keyHex: hex };
}

async function mirrorAccountExists(accountId: string): Promise<boolean> {
  const url = `https://testnet.mirrornode.hedera.com/api/v1/accounts/${accountId}`;
  const response = await fetch(url, { cache: "no-store" });
  return response.ok;
}

async function waitForTokenBalance(accountId: string, tokenId: string, minimum: bigint): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const url = `https://testnet.mirrornode.hedera.com/api/v1/accounts/${accountId}`;
    const response = await fetch(url, { cache: "no-store" });
    if (response.ok) {
      const body = (await response.json()) as { balance?: { tokens?: Array<{ token_id: string; balance: number }> } };
      const entry = body.balance?.tokens?.find((token) => token.token_id === tokenId);
      if (entry && BigInt(entry.balance) >= minimum) return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`mirror node did not observe ${minimum} of ${tokenId} on ${accountId}`);
}

async function main(): Promise<void> {
  loadHalflifeEnv();
  const env = readEnv(ENV_PATH);
  const operatorIdRaw = process.env.HEDERA_ACCOUNT_ID ?? env.HEDERA_ACCOUNT_ID;
  const operatorKeyRaw = process.env.HEDERA_PRIVATE_KEY ?? env.HEDERA_PRIVATE_KEY;
  if (!operatorIdRaw || !operatorKeyRaw) {
    throw new Error("Set HEDERA_ACCOUNT_ID and HEDERA_PRIVATE_KEY in .env.local first");
  }

  const networkName = (process.env.HALFLIFE_NETWORK ?? env.HALFLIFE_NETWORK ?? "hedera:testnet").includes("mainnet")
    ? "mainnet"
    : "testnet";
  if (networkName === "mainnet") {
    throw new Error("scripts/hedera-setup.ts is testnet-only; create mainnet accounts and a real USDC asset manually");
  }

  const operatorId = AccountId.fromString(operatorIdRaw);
  const operatorKey = PrivateKey.fromStringECDSA(
    operatorKeyRaw.startsWith("0x") ? operatorKeyRaw : `0x${operatorKeyRaw}`,
  );
  const client = Client.forTestnet().setOperator(operatorId, operatorKey);

  const info = await new AccountInfoQuery().setAccountId(operatorId).execute(client);
  console.log(`operator ${operatorId.toString()} · ${info.balance.toString()} · key ${operatorKey.publicKey.toString().slice(0, 16)}…`);

  let buyerId = RESET ? "" : (env.HALFLIFE_BUYER_ACCOUNT_ID ?? "");
  let buyerKey = RESET ? "" : (env.HALFLIFE_BUYER_PRIVATE_KEY ?? "");
  if (!buyerId || !buyerKey) {
    console.log("creating buyer account…");
    const created = await createAccount(client, operatorId, operatorKey, "buyer");
    buyerId = created.accountId;
    buyerKey = created.keyHex;
    console.log(`buyer ${buyerId}`);
  } else {
    const exists = await mirrorAccountExists(buyerId);
    if (!exists) throw new Error(`HALFLIFE_BUYER_ACCOUNT_ID=${buyerId} does not exist on testnet; pass --reset`);
    console.log(`reusing buyer ${buyerId}`);
  }

  let sellerId = RESET ? "" : (env.HALFLIFE_SELLER_ACCOUNT_ID ?? "");
  let sellerKey = RESET ? "" : (env.HALFLIFE_SELLER_PRIVATE_KEY ?? "");
  if (!sellerId || !sellerKey) {
    console.log("creating seller account…");
    const created = await createAccount(client, operatorId, operatorKey, "seller");
    sellerId = created.accountId;
    sellerKey = created.keyHex;
    console.log(`seller ${sellerId}`);
  } else {
    const exists = await mirrorAccountExists(sellerId);
    if (!exists) throw new Error(`HALFLIFE_SELLER_ACCOUNT_ID=${sellerId} does not exist on testnet; pass --reset`);
    console.log(`reusing seller ${sellerId}`);
  }

  let tokenId = RESET ? "" : (env.HALFLIFE_ASSET_ID ?? "");
  if (!tokenId || tokenId === "0.0.0" || tokenId === "0.0.429274") {
    console.log("creating HTS USD token…");
    const receipt = await (
      await new TokenCreateTransaction()
        .setTokenName("Halflife USD")
        .setTokenSymbol(TOKEN_SYMBOL)
        .setTokenType(TokenType.FungibleCommon)
        .setDecimals(TOKEN_DECIMALS)
        .setInitialSupply(TOKEN_SUPPLY)
        .setTreasuryAccountId(operatorId)
        .setAdminKey(operatorKey.publicKey)
        .setSupplyKey(operatorKey.publicKey)
        .setFreezeDefault(false)
        .execute(client)
    ).getReceipt(client);
    if (!receipt.tokenId) throw new Error("token creation returned no token id");
    tokenId = receipt.tokenId.toString();
    console.log(`token ${tokenId}`);
  } else {
    console.log(`reusing token ${tokenId}`);
  }

  const token = TokenId.fromString(tokenId);
  const buyerBalance = await new AccountInfoQuery().setAccountId(AccountId.fromString(buyerId)).execute(client);
  const buyerHasToken = buyerBalance.tokenRelationships
    .get(token)
    ?.balance.toBigInt() ?? 0n;
  if (buyerHasToken < BigInt(BUYER_TOKENS)) {
    console.log(`funding buyer with ${BUYER_TOKENS / 10 ** TOKEN_DECIMALS} ${TOKEN_SYMBOL}…`);
    await (
      await new TransferTransaction()
        .addTokenTransfer(token, operatorId, -BUYER_TOKENS)
        .addTokenTransfer(token, AccountId.fromString(buyerId), BUYER_TOKENS)
        .execute(client)
    ).getReceipt(client);
  }
  await waitForTokenBalance(buyerId, tokenId, BigInt(BUYER_TOKENS));

  const next: EnvMap = {
    ...env,
    HALFLIFE_NETWORK: "hedera:testnet",
    HALFLIFE_FACILITATOR_URL: env.HALFLIFE_FACILITATOR_URL ?? "https://x402.org/facilitator",
    HALFLIFE_PUBLIC_BASE_URL: env.HALFLIFE_PUBLIC_BASE_URL ?? "http://localhost:3000",
    HEDERA_ACCOUNT_ID: operatorId.toString(),
    HEDERA_PRIVATE_KEY: operatorKeyRaw,
    HALFLIFE_BUYER_ACCOUNT_ID: buyerId,
    HALFLIFE_BUYER_PRIVATE_KEY: buyerKey,
    HALFLIFE_SELLER_ACCOUNT_ID: sellerId,
    HALFLIFE_SELLER_PRIVATE_KEY: sellerKey,
    HALFLIFE_ASSET_ID: tokenId,
    HALFLIFE_ASSET_SYMBOL: TOKEN_SYMBOL,
    HALFLIFE_ASSET_DECIMALS: String(TOKEN_DECIMALS),
    HALFLIFE_QUOTE_TTL_SECONDS: env.HALFLIFE_QUOTE_TTL_SECONDS ?? "300",
    HALFLIFE_QUOTE_FUTURE_SKEW_SECONDS: env.HALFLIFE_QUOTE_FUTURE_SKEW_SECONDS ?? "5",
    HALFLIFE_DEMAND_ENABLED: env.HALFLIFE_DEMAND_ENABLED ?? "false",
    HALFLIFE_ALLOWED_DATASETS: env.HALFLIFE_ALLOWED_DATASETS ?? "1,2,3,4",
    HALFLIFE_MAX_BUY_USD: env.HALFLIFE_MAX_BUY_USD ?? "5",
    HALFLIFE_HOURLY_BUDGET_USD: env.HALFLIFE_HOURLY_BUDGET_USD ?? "50",
    HALFLIFE_HBAR_USD: env.HALFLIFE_HBAR_USD ?? "0.20",
    OPENCODE_API_KEY: env.OPENCODE_API_KEY ?? "",
    OPENCODE_GO_BASE_URL: env.OPENCODE_GO_BASE_URL ?? "https://opencode.ai/inference/go/openai/v1",
    OPENCODE_MODEL: env.OPENCODE_MODEL ?? "opencode-go/deepseek-v4.1-flash",
  };
  writeEnv(ENV_PATH, next);

  console.log("\nwrote .env.local");
  console.log(`  network   hedera:testnet`);
  console.log(`  buyer     ${buyerId} (${BUYER_TOKENS / 10 ** TOKEN_DECIMALS} ${TOKEN_SYMBOL})`);
  console.log(`  seller    ${sellerId} (x402 payTo)`);
  console.log(`  token     ${tokenId} (${TOKEN_DECIMALS} dp)`);
  console.log(`  hashscan  https://hashscan.io/testnet/token/${tokenId}`);
  console.log("\nnext: npm run seed && npm run ingest && npm run dev");
  client.close();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
