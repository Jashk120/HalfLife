import {
  ContractExecuteTransaction,
  ContractFunctionParameters,
  ContractId,
  Hbar,
  Long,
} from "@hiero-ledger/sdk";
import {
  createPublicClient,
  defineChain,
  http,
  type Address,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { fetchMirrorAccount, mirrorNodeUrl } from "@halflife/core";

import type { AgentConfig } from "./config.ts";
import { hederaClient, hederaNetwork } from "./hedera.ts";
import type { ExecutionResult, MarketView } from "./types.ts";

export const hederaTestnet = defineChain({
  id: 296,
  name: "Hedera Testnet",
  nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet.hashio.io/api"] } },
  blockExplorers: { default: { name: "HashScan", url: "https://hashscan.io/testnet" } },
});

export const hederaMainnet = defineChain({
  id: 295,
  name: "Hedera Mainnet",
  nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: { default: { http: ["https://mainnet.hashio.io/api"] } },
  blockExplorers: { default: { name: "HashScan", url: "https://hashscan.io/mainnet" } },
});

/** Minimal read ABI. Writes go through the Hedera SDK so the account id signs directly. */
export const MARKET_ABI = [
  {
    type: "function",
    name: "marketCount",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "MIN_BET",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "getMarket",
    stateMutability: "view",
    inputs: [{ name: "marketId", type: "uint256" }],
    outputs: [
      { name: "creator", type: "address" },
      { name: "createdAt", type: "uint64" },
      { name: "closeAt", type: "uint64" },
      { name: "resolved", type: "bool" },
      { name: "yesWins", type: "bool" },
      { name: "yesPool", type: "uint256" },
      { name: "noPool", type: "uint256" },
      { name: "question", type: "string" },
    ],
  },
  {
    type: "function",
    name: "getPosition",
    stateMutability: "view",
    inputs: [
      { name: "marketId", type: "uint256" },
      { name: "trader", type: "address" },
    ],
    outputs: [
      { name: "yes", type: "uint256" },
      { name: "no", type: "uint256" },
      { name: "claimed", type: "bool" },
    ],
  },
  {
    type: "function",
    name: "impliedYesBps",
    stateMutability: "view",
    inputs: [{ name: "marketId", type: "uint256" }],
    outputs: [{ type: "uint256" }],
  },
] as const;

function chainFor(config: AgentConfig) {
  return config.chainId === 295 ? hederaMainnet : hederaTestnet;
}

export function publicClient(config: AgentConfig): PublicClient {
  return createPublicClient({ chain: chainFor(config), transport: http(config.rpcUrl) }) as PublicClient;
}

/** The ECDSA key's derived EVM address (may not be the account's canonical long-zero address). */
export function agentAddress(config: AgentConfig): Address {
  const key = config.privateKey.startsWith("0x") ? config.privateKey : `0x${config.privateKey}`;
  return privateKeyToAccount(key as `0x${string}`).address;
}

/** The account's canonical EVM address from the mirror node (long-zero when no alias is set). */
export async function accountEvmAddress(config: AgentConfig): Promise<string> {
  const account = await fetchMirrorAccount(config.network, config.accountId);
  return account?.evmAddress ?? agentAddress(config);
}

export function marketAddress(config: AgentConfig): Address {
  if (!config.marketAddress) {
    throw new Error("No market contract configured. Run `npm run agent:deploy` or set AGENT_MARKET_ADDRESS.");
  }
  return config.marketAddress;
}

export function contractId(config: AgentConfig): string {
  if (config.contractId) return config.contractId;
  return ContractId.fromEvmAddress(0, 0, marketAddress(config)).toString();
}

export function txUrl(config: AgentConfig, transactionId: string): string {
  return `https://hashscan.io/${hederaNetwork(config.network)}/transaction/${encodeURIComponent(transactionId)}`;
}

export function mirrorResultUrl(config: AgentConfig, transactionId: string): string {
  return `${mirrorNodeUrl(config.network)}/api/v1/transactions/${encodeURIComponent(transactionId)}`;
}

export function hbar(value: bigint): number {
  // Hedera's EVM uses tinybars (8 decimals) for msg.value, balances and calls.
  return Number(value) / 1e8;
}

export function toTinybar(value: number): number {
  return Math.round(value * 1e8);
}

export async function readMarket(config: AgentConfig, marketId: bigint): Promise<MarketView | null> {
  const client = publicClient(config);
  try {
    const result = (await client.readContract({
      address: marketAddress(config),
      abi: MARKET_ABI,
      functionName: "getMarket",
      args: [marketId],
    })) as readonly [Address, bigint, bigint, boolean, boolean, bigint, bigint, string];
    const yes = result[5];
    const no = result[6];
    const total = yes + no;
    return {
      id: marketId.toString(),
      question: result[7],
      creator: result[0],
      createdAt: Number(result[1]),
      closeAt: Number(result[2]),
      resolved: result[3],
      yesWins: result[4],
      yesPoolHbar: hbar(yes),
      noPoolHbar: hbar(no),
      impliedYesBps: total === 0n ? 5000 : Number((yes * 10_000n) / total),
    };
  } catch {
    return null;
  }
}

export async function marketCount(config: AgentConfig): Promise<number> {
  const count = (await publicClient(config).readContract({
    address: marketAddress(config),
    abi: MARKET_ABI,
    functionName: "marketCount",
  })) as bigint;
  return Number(count);
}

export async function findOpenMarket(
  config: AgentConfig,
  opts: { marketId?: string; question?: string } = {},
): Promise<MarketView | null> {
  if (opts.marketId) {
    const market = await readMarket(config, BigInt(opts.marketId));
    if (!market) throw new Error(`market ${opts.marketId} not found at ${marketAddress(config)}`);
    return market;
  }
  const count = await marketCount(config);
  const now = Math.floor(Date.now() / 1000);
  for (let id = count; id >= Math.max(1, count - 40); id -= 1) {
    const market = await readMarket(config, BigInt(id));
    if (!market) continue;
    if (market.resolved || market.closeAt <= now) continue;
    if (opts.question && market.question !== opts.question) continue;
    return market;
  }
  return null;
}

type MirrorTransaction = {
  consensusTimestamp: string | null;
  evmHash: string | null;
  result: string | null;
};

async function mirrorTransaction(config: AgentConfig, transactionId: string): Promise<MirrorTransaction> {
  try {
    const response = await fetch(mirrorResultUrl(config, transactionId), {
      headers: { accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) return { consensusTimestamp: null, evmHash: null, result: null };
    const body = (await response.json()) as {
      transactions?: Array<{ consensus_timestamp?: string; transaction_hash?: string; result?: string }>;
    };
    const entry = body.transactions?.[0];
    return {
      consensusTimestamp: entry?.consensus_timestamp ?? null,
      evmHash: entry?.transaction_hash ?? null,
      result: entry?.result ?? null,
    };
  } catch {
    return { consensusTimestamp: null, evmHash: null, result: null };
  }
}

async function executeContract(
  config: AgentConfig,
  functionName: string,
  params: ContractFunctionParameters,
  opts: { gas: number; payableHbar?: number; operator?: boolean },
): Promise<{ transactionId: string; status: string; details: MirrorTransaction }> {
  const client = opts.operator
    ? hederaClient(
        config.network,
        process.env.HEDERA_ACCOUNT_ID ?? "",
        process.env.HEDERA_PRIVATE_KEY ?? "",
      )
    : hederaClient(config.network, config.accountId, config.privateKey);

  try {
    const transaction = new ContractExecuteTransaction()
      .setContractId(contractId(config))
      .setGas(opts.gas)
      .setFunction(functionName, params);
    if (opts.payableHbar !== undefined) {
      transaction.setPayableAmount(Hbar.fromTinybars(toTinybar(opts.payableHbar)));
    }

    const response = await transaction.execute(client);
    const receipt = await response.getReceipt(client);
    const transactionId = response.transactionId.toString();
    const status = receipt.status.toString();
    if (status !== "SUCCESS") throw new Error(`${functionName} failed with status ${status} (${transactionId})`);
    const details = await mirrorTransaction(config, transactionId);
    return { transactionId, status, details };
  } finally {
    client.close();
  }
}

export async function createMarket(config: AgentConfig, question: string, closeAt: number): Promise<MarketView> {
  const before = await marketCount(config);
  const params = new ContractFunctionParameters().addString(question).addUint64(closeAt);
  await executeContract(config, "createMarket", params, { gas: 3_000_000 });
  const after = await marketCount(config);
  const id = BigInt(after > before ? after : before + 1);
  // Hedera's JSON-RPC relay can lag the native SDK receipt by a moment.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const market = await readMarket(config, id);
    if (market) return market;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`market ${id} was created but is not readable through the JSON-RPC relay yet`);
}

export async function placeBet(
  config: AgentConfig,
  marketId: bigint,
  side: "yes" | "no",
  stakeHbar: number,
  opts: { operator?: boolean } = {},
): Promise<ExecutionResult> {
  const params = new ContractFunctionParameters().addUint256(Long.fromString(marketId.toString(), true));
  const result = await executeContract(config, side === "yes" ? "buyYes" : "buyNo", params, {
    gas: 800_000,
    payableHbar: stakeHbar,
    operator: opts.operator,
  });
  return {
    ok: true,
    marketId: marketId.toString(),
    side,
    stakeHbar,
    transactionId: result.transactionId,
    evmHash: result.details.evmHash,
    consensusTimestamp: result.details.consensusTimestamp,
    hashscanUrl: txUrl(config, result.transactionId),
    mirrorUrl: mirrorResultUrl(config, result.transactionId),
  };
}

export async function resolveMarket(
  config: AgentConfig,
  marketId: bigint,
  yesWins: boolean,
): Promise<{ transactionId: string; url: string }> {
  const params = new ContractFunctionParameters().addUint256(Long.fromString(marketId.toString(), true)).addBool(yesWins);
  const result = await executeContract(config, "resolve", params, { gas: 300_000 });
  return { transactionId: result.transactionId, url: txUrl(config, result.transactionId) };
}

export async function claim(
  config: AgentConfig,
  marketId: bigint,
): Promise<{ transactionId: string; url: string }> {
  const params = new ContractFunctionParameters().addUint256(Long.fromString(marketId.toString(), true));
  const result = await executeContract(config, "claim", params, { gas: 400_000 });
  return { transactionId: result.transactionId, url: txUrl(config, result.transactionId) };
}

export async function balanceHbar(config: AgentConfig): Promise<number> {
  const account = await fetchMirrorAccount(config.network, config.accountId);
  return Number(account?.hbarBalanceTinybar ?? 0) / 1e8;
}
