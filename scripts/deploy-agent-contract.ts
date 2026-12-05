import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { loadHalflifeEnv } from "@halflife/core";

import { hederaMainnet, hederaTestnet } from "../agent/src/chain.ts";
import { repoRoot, saveDeployment } from "../agent/src/paths.ts";

loadHalflifeEnv();

const force = process.argv.includes("--force");
const artifactPath = join(repoRoot, "contracts", "out", "HalflifeMarket.sol", "HalflifeMarket.json");
const deploymentPath = join(repoRoot, ".halflife", "agent", "contract.json");

if (existsSync(deploymentPath) && !force) {
  const existing = JSON.parse(readFileSync(deploymentPath, "utf8")) as { address: string };
  console.log(`Contract already deployed at ${existing.address}. Use --force to deploy another.`);
  process.exit(0);
}

if (!existsSync(artifactPath)) {
  console.log("Building contracts with forge…");
  execFileSync("forge", ["build", "--skip", "test"], { cwd: join(repoRoot, "contracts"), stdio: "inherit" });
}

const artifact = JSON.parse(readFileSync(artifactPath, "utf8")) as {
  abi: unknown[];
  bytecode: { object: string };
};

const accountId = process.env.HEDERA_ACCOUNT_ID?.trim();
const rawKey = process.env.HEDERA_PRIVATE_KEY?.trim();
if (!accountId || !rawKey) throw new Error("HEDERA_ACCOUNT_ID and HEDERA_PRIVATE_KEY are required to deploy");

const chainId = Number(process.env.AGENT_CHAIN_ID ?? 296);
const chain = chainId === 295 ? hederaMainnet : hederaTestnet;
const rpcUrl =
  process.env.AGENT_RPC_URL?.trim() ||
  (chainId === 295 ? "https://mainnet.hashio.io/api" : "https://testnet.hashio.io/api");

const account = privateKeyToAccount((rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as `0x${string}`);
const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
const wallet = createWalletClient({ account, chain, transport: http(rpcUrl) });

console.log(`Deploying HalflifeMarket from ${account.address} to ${chain.name}…`);
const gasPrice = await publicClient.getGasPrice();
const hash = await wallet.deployContract({
  abi: artifact.abi,
  bytecode: (artifact.bytecode.object.startsWith("0x") ? artifact.bytecode.object : `0x${artifact.bytecode.object}`) as `0x${string}`,
  // Hedera's EVM sees msg.value in tinybars: 100_000 = 0.001 HBAR.
  args: [100_000n],
  gasPrice,
  gas: 3_000_000n,
});
console.log(`Deploy tx ${hash}`);
const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
if (receipt.status !== "success" || !receipt.contractAddress) {
  throw new Error(`deployment failed: status=${receipt.status} hash=${hash}`);
}

let contractId = "";
try {
  const response = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/contracts/${receipt.contractAddress}`);
  if (response.ok) {
    const body = (await response.json()) as { contract_id?: string };
    contractId = body.contract_id ?? "";
  }
} catch {
  // contract id is optional; the SDK can derive it from the EVM address
}

const deployment = {
  address: receipt.contractAddress,
  contractId,
  txHash: hash,
  deployedAt: new Date().toISOString(),
  chainId,
  network: chainId === 295 ? "hedera:mainnet" : "hedera:testnet",
};
saveDeployment(deployment);

console.log("");
console.log(`HalflifeMarket deployed at ${deployment.address}`);
console.log(`Explorer: https://hashscan.io/${chainId === 295 ? "mainnet" : "testnet"}/contract/${deployment.address}`);
console.log(`Deployment written to .halflife/agent/contract.json`);
