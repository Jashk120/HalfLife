import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { loadHalflifeEnv, readConfig } from "@halflife/core";

import { repoRoot } from "../agent/src/paths.ts";

loadHalflifeEnv();

const args = process.argv.slice(2);
const seeded = args.includes("--seed");
const noLlm = args.includes("--no-llm");

function run(command: string, argv: string[]): void {
  console.log(`\n$ ${command} ${argv.join(" ")}`);
  execFileSync(command, argv, { cwd: repoRoot, stdio: "inherit", env: process.env });
}

async function appReady(): Promise<boolean> {
  const config = readConfig();
  try {
    const response = await fetch(`${config.publicBaseUrl}/api/health`, {
      signal: AbortSignal.timeout(5_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const config = readConfig();
  if (!(await appReady())) {
    console.error(`Halflife app is not reachable at ${config.publicBaseUrl}.`);
    console.error("Start it in another terminal with: npm run dev");
    process.exitCode = 1;
    return;
  }

  if (!existsSync(join(repoRoot, ".halflife", "agent", "contract.json")) && !process.env.AGENT_MARKET_ADDRESS) {
    run("npm", ["run", "agent:deploy"]);
  }

  run("npm", ["run", "ingest"]);

  const cycleArgs = ["run", "agent:cycle", "--"];
  if (noLlm) cycleArgs.push("--no-llm");

  if (seeded) {
    if (!process.env.AGENT_QUESTION) {
      console.error("Set AGENT_QUESTION to the market question you want to seed, or omit --seed.");
      process.exitCode = 1;
      return;
    }
    const output = execFileSync("npx", ["tsx", "agent/src/cli.ts", "create", process.env.AGENT_QUESTION, "--hours", "1"], {
      cwd: repoRoot,
      encoding: "utf8",
      env: process.env,
    });
    const match = output.match(/"id":\s*"(\d+)"/);
    if (!match) throw new Error(`could not read market id from create output:\n${output}`);
    const marketId = match[1];
    run("npx", ["tsx", "agent/src/cli.ts", "seed", marketId, "no", "1"]);
    cycleArgs.push("--market", marketId);
  }

  run("npm", cycleArgs);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
