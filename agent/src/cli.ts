#!/usr/bin/env node
import { readAgentConfig, type AgentConfig, type CycleOptions } from "./config.ts";
import { verifyAuditTrail } from "./audit.ts";
import {
  accountEvmAddress,
  balanceHbar,
  claim,
  createMarket,
  marketCount,
  placeBet,
  readMarket,
  resolveMarket,
} from "./chain.ts";
import { runCycle, type CycleEvent } from "./cycle.ts";
import { readTopicMessages, truncate } from "./hedera.ts";
import { ensureIdentity, identityLinks, verifyIdentity } from "./identity.ts";
import { loadDeployment, loadIdentity, loadState, utcDay } from "./paths.ts";
import { bold, cyan, dim, green, kv, magenta, red, rule, warn, yellow } from "./tui.ts";

type Flags = Record<string, string | boolean>;

function parseArgs(argv: string[]): { positional: string[]; flags: Flags } {
  const positional: string[] = [];
  const flags: Flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const [key, inline] = arg.slice(2).split("=");
    if (inline !== undefined) {
      flags[key] = inline;
    } else if (argv[index + 1] && !argv[index + 1].startsWith("--")) {
      flags[key] = argv[index + 1];
      index += 1;
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

function asString(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asBool(value: string | boolean | undefined): boolean {
  return value === true || value === "true" || value === "1";
}

function printEvent(event: CycleEvent, config: AgentConfig): void {
  switch (event.stage) {
    case "identity":
      warn("identity", event.detail);
      break;
    case "perception": {
      warn("perceive", event.detail);
      for (const purchase of event.perception.purchases) {
        console.log(
          `  ${green("✓")} ${purchase.datasetSlug.padEnd(18)} #${purchase.snapshotId.padEnd(4)} age ${String(purchase.ageSeconds).padStart(4)}s  paid ${purchase.priceUsd} ${purchase.asset}  ${dim(purchase.transactionId)}`,
        );
      }
      for (const missing of event.perception.missing) {
        console.log(`  ${yellow("!")} ${dim(missing)}`);
      }
      break;
    }
    case "market":
      warn(`market ${event.created ? "created" : "reused"}`, `${event.detail}`);
      break;
    case "analyst":
      warn("analyst", event.detail);
      break;
    case "guardrails":
      warn("guardrails", event.detail);
      break;
    case "risk":
      warn("risk officer", event.detail);
      break;
    case "execution":
      okLine("executed", `${event.execution.side.toUpperCase()} ${event.execution.stakeHbar} HBAR · ${event.execution.transactionId}`);
      break;
    case "audit":
      okLine("audit", event.detail);
      break;
  }
}

function okLine(label: string, detail: string): void {
  console.log(`${green("✓")} ${bold(label)} ${dim(detail)}`);
}

function printRecord(record: Awaited<ReturnType<typeof runCycle>>, config: AgentConfig): void {
  console.log("");
  console.log(rule("SENTINEL CYCLE"));
  kv("status", record.status.toUpperCase(), record.status === "executed" ? green : record.status === "hold" ? yellow : red);
  kv("question", truncate(record.question, 100));
  kv("agent", record.agentUaid.split(";")[0]);
  kv("data", `${record.purchases.length} x402 purchase(s) · ${record.purchases.reduce((sum, purchase) => sum + Number(purchase.priceUsd), 0).toFixed(4)} ${config.halflife.asset.symbol}`);
  kv("decision", `${record.decision.action} · conf ${record.decision.confidence.toFixed(2)} · P(YES) ${record.decision.estimatedProbability.toFixed(2)} · ${record.decision.engine}`);
  console.log(`  ${dim(record.decision.thesis)}`);
  if (record.decision.signals.length) console.log(`  ${dim("signals:")} ${record.decision.signals.slice(0, 4).join(" · ")}`);
  kv("guardrails", record.guardrails.ok ? "PASS" : "BLOCKED", record.guardrails.ok ? green : red);
  if (!record.guardrails.ok) for (const reason of record.guardrails.reasons) console.log(`  ${red("✗")} ${dim(reason)}`);
  kv("risk", record.risk.approve ? `APPROVE (${record.risk.adjustedStakeHbar} HBAR)` : "VETO", record.risk.approve ? green : red);
  for (const concern of record.risk.concerns.slice(0, 4)) console.log(`  ${yellow("!")} ${dim(concern)}`);
  if (record.execution) {
    kv("trade", `${record.execution.side.toUpperCase()} ${record.execution.stakeHbar} HBAR`, magenta);
    kv("hedera tx", record.execution.transactionId);
    kv("hashscan", record.execution.hashscanUrl, cyan);
  }
  if (record.audit) {
    kv("HCS audit", `${record.audit.topicId} #${record.audit.sequenceNumber}`);
    kv("audit link", record.audit.hashscanUrl, cyan);
  }
  if (record.note) console.log(`${yellow("!")} ${dim(record.note)}`);
}

async function cmdCycle(config: AgentConfig, flags: Flags): Promise<void> {
  const opts: CycleOptions = {
    useLlm: !asBool(flags["no-llm"]) && config.llm.enabled,
    approve: asBool(flags.approve),
    forceStakeHbar: asString(flags.stake) ? Number(flags.stake) : undefined,
    marketId: asString(flags.market),
    question: asString(flags.question),
  };
  console.log(rule("HALFLIFE SENTINEL"));
  console.log(`${bold("autonomous prediction-market agent")} ${dim("· x402 data · HCS-14 identity · HCS audit")}`);
  console.log(`${dim("network")} ${config.network}  ${dim("agent")} ${config.accountId}  ${dim("contract")} ${config.marketAddress ?? "none"}`);
  console.log(`${dim("balance")} ${(await balanceHbar(config)).toFixed(4)} HBAR  ${dim("daily")} ${loadState().daily.spentHbar} HBAR / ${config.guardrails.dailyBudgetHbar} HBAR`);
  console.log("");

  const record = await runCycle(config, opts, { onEvent: (event) => printEvent(event, config) });
  if (asBool(flags.json)) {
    console.log(JSON.stringify(record, null, 2));
  } else {
    printRecord(record, config);
  }
}

async function cmdIdentity(config: AgentConfig, flags: Flags): Promise<void> {
  const address = await accountEvmAddress(config);
  const { identity, created, published } = await ensureIdentity(config, address);
  const links = identityLinks(identity);
  const check = verifyIdentity(identity);
  if (asBool(flags.json)) {
    console.log(JSON.stringify({ identity, verify: check, links }, null, 2));
    return;
  }
  console.log(rule("HCS-14 IDENTITY"));
  kv("account", `${identity.accountId} · ${identity.evmAddress}`);
  kv("identity topic", identity.identityTopicId);
  kv("audit topic", identity.auditTopicId);
  console.log("");
  kv("trader UAID", identity.trader.uaid, cyan);
  kv("risk UAID", identity.riskOfficer.uaid, cyan);
  console.log("");
  kv("hash verifies", check.ok ? "YES" : "NO", check.ok ? green : red);
  kv("topics", created ? "created now" : "reused");
  kv("profile", published ? "published to HCS" : "already published");
  kv("identity link", links.identityTopic, cyan);
  kv("audit link", links.auditTopic, cyan);
}

async function cmdStatus(config: AgentConfig, flags: Flags): Promise<void> {
  const identity = loadIdentity();
  const state = loadState();
  const deployment = loadDeployment();
  const address = await accountEvmAddress(config);
  const balance = await balanceHbar(config);

  const status = {
    network: config.network,
    accountId: config.accountId,
    evmAddress: address,
    balanceHbar: balance,
    contract: deployment?.address ?? config.marketAddress,
    identity,
    identityLinks: identity ? identityLinks(identity) : null,
    daily: { ...state.daily, today: utcDay() },
    cycles: state.cycles,
    last: state.last,
    markets: state.markets.slice(-5),
    openMarkets: [] as Awaited<ReturnType<typeof readMarket>>[],
    audit: identity ? await verifyAuditTrail(config, identity, 60).catch(() => []) : [],
  };

  try {
    const count = await marketCount(config);
    for (let id = count; id >= Math.max(1, count - 8); id -= 1) {
      const market = await readMarket(config, BigInt(id));
      if (market && !market.resolved && market.closeAt > Math.floor(Date.now() / 1000)) status.openMarkets.push(market);
    }
  } catch {
    // no contract yet
  }

  if (asBool(flags.json)) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }

  console.log(rule("SENTINEL STATUS"));
  kv("network", config.network);
  kv("agent", `${config.accountId} · ${address}`);
  kv("balance", `${balance.toFixed(4)} HBAR`);
  kv("contract", deployment?.address ?? config.marketAddress ?? "not deployed", deployment ? green : red);
  kv("cycles", String(state.cycles));
  kv("daily spend", `${state.daily.spentHbar} HBAR · ${state.daily.dataSpendUsd} ${config.halflife.asset.symbol}`);
  if (identity) {
    console.log("");
    kv("trader UAID", identity.trader.uaid, cyan);
    kv("risk UAID", identity.riskOfficer.uaid, cyan);
    kv("audit topic", identity.auditTopicId);
  }
  if (status.openMarkets.length) {
    console.log("");
    console.log(bold("Open markets"));
    for (const market of status.openMarkets) {
      if (!market) continue;
      console.log(
        `  #${market.id} ${truncate(market.question, 62)} ${dim(`implied YES ${(market.impliedYesBps / 100).toFixed(1)}% · closes ${new Date(market.closeAt * 1000).toISOString()}`)}`,
      );
    }
  }
  if (status.audit.length) {
    console.log("");
    console.log(bold("Recent HCS audit messages"));
    for (const entry of status.audit.slice(0, 5)) {
      console.log(`  #${entry.sequenceNumber} ${entry.ok ? green("schema ok") : red("invalid")} ${dim(entry.cycleId ?? "")}`);
    }
  }
  if (state.last) {
    console.log("");
    console.log(bold("Last cycle"));
    console.log(`  ${state.last.status} · ${state.last.decision.action} · ${state.last.decision.thesis.slice(0, 140)}`);
  }
}

async function cmdCreate(config: AgentConfig, positional: string[], flags: Flags): Promise<void> {
  const question = positional.join(" ").trim();
  if (!question) throw new Error("usage: agent create \"<question>\" [--hours 1]");
  const hours = asString(flags.hours) ? Number(flags.hours) : config.marketHours;
  const closeAt = Math.floor(Date.now() / 1000) + Math.max(5, Math.round(hours * 3600));
  const market = await createMarket(config, question, closeAt);
  console.log(rule("MARKET CREATED"));
  console.log(JSON.stringify(market, null, 2));
}

async function cmdSeed(config: AgentConfig, positional: string[]): Promise<void> {
  const [id, side, amount] = positional;
  if (!id || (side !== "yes" && side !== "no") || !amount) {
    throw new Error("usage: agent seed <marketId> <yes|no> <hbar>");
  }
  const result = await placeBet(config, BigInt(id), side, Number(amount), { operator: true });
  console.log(rule("LIQUIDITY SEED (operator)"));
  console.log(`${side.toUpperCase()} ${amount} HBAR on market #${id}`);
  console.log(result.hashscanUrl);
}

async function cmdResolve(config: AgentConfig, positional: string[]): Promise<void> {
  const [id, outcome] = positional;
  if (!id || (outcome !== "yes" && outcome !== "no")) throw new Error("usage: agent resolve <marketId> <yes|no>");
  const result = await resolveMarket(config, BigInt(id), outcome === "yes");
  console.log(rule("MARKET RESOLVED"));
  console.log(`${outcome.toUpperCase()} · ${result.url}`);
}

async function cmdClaim(config: AgentConfig, positional: string[]): Promise<void> {
  const [id] = positional;
  if (!id) throw new Error("usage: agent claim <marketId>");
  const result = await claim(config, BigInt(id));
  console.log(rule("CLAIMED"));
  console.log(result.url);
}

async function cmdMarkets(config: AgentConfig): Promise<void> {
  const count = await marketCount(config);
  console.log(rule("MARKETS"));
  for (let id = count; id >= Math.max(1, count - 20); id -= 1) {
    const market = await readMarket(config, BigInt(id));
    if (!market) continue;
    const state = market.resolved ? (market.yesWins ? "resolved YES" : "resolved NO") : market.closeAt <= Date.now() / 1000 ? "closed" : "open";
    console.log(
      `#${market.id} ${state.padEnd(12)} YES ${(market.impliedYesBps / 100).toFixed(1)}%  ${truncate(market.question, 70)}`,
    );
  }
}

async function cmdVerify(config: AgentConfig): Promise<void> {
  const identity = loadIdentity();
  if (!identity) throw new Error("no identity yet; run `npm run agent -- identity`");
  const check = verifyIdentity(identity);
  const audit = await verifyAuditTrail(config, identity, 25);
  console.log(rule("VERIFY"));
  kv("trader UAID", check.trader ? "HASH OK" : "MISMATCH", check.trader ? green : red);
  kv("risk UAID", check.riskOfficer ? "HASH OK" : "MISMATCH", check.riskOfficer ? green : red);
  kv("audit messages", String(audit.length));
  for (const entry of audit) {
    console.log(`  #${entry.sequenceNumber} ${entry.ok ? green("schema ok") : red("invalid")} ${dim(entry.cycleId ?? entry.error ?? "")}`);
  }
  const raw = await readTopicMessages(config.network, identity.auditTopicId, 1);
  if (raw[0]) {
    console.log("");
    console.log(bold("Newest audit message"));
    try {
      const parsed = JSON.parse(raw[0].message) as Record<string, unknown>;
      console.log(JSON.stringify(parsed, null, 2).slice(0, 2000));
    } catch {
      console.log(raw[0].message.slice(0, 1000));
    }
  }
}

async function cmdHelp(): Promise<void> {
  console.log(`Halflife Sentinel — autonomous DeFi agent on Hedera

Commands:
  identity                     create/reuse HCS-14 identity + audit topics
  cycle [flags]                run one autonomous cycle (default)
  status                       balances, contract, identity, open markets, audit
  markets                      list recent on-chain markets
  create "<question>"          open a market manually (--hours N)
  seed <id> <yes|no> <hbar>    add counterparty liquidity from the operator key
  resolve <id> <yes|no>        resolve a closed market (creator only)
  claim <id>                   claim a resolved position
  verify                       recompute HCS-14 hashes and verify the HCS audit log

Cycle flags:
  --no-llm                     use the deterministic baseline instead of the LLM
  --approve                    approve a stake above AGENT_APPROVAL_THRESHOLD_HBAR
  --market <id>                trade an existing market
  --question "<text>"          override the market question
  --stake <hbar>               force the analyst stake (guardrails still apply)
  --json                       print the full cycle record as JSON
`);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { positional, flags } = parseArgs(argv);
  const command = positional.shift() ?? "cycle";
  const config = readAgentConfig();

  switch (command) {
    case "cycle":
      return cmdCycle(config, flags);
    case "identity":
      return cmdIdentity(config, flags);
    case "status":
      return cmdStatus(config, flags);
    case "create":
      return cmdCreate(config, positional, flags);
    case "seed":
      return cmdSeed(config, positional);
    case "resolve":
      return cmdResolve(config, positional);
    case "claim":
      return cmdClaim(config, positional);
    case "markets":
      return cmdMarkets(config);
    case "verify":
      return cmdVerify(config);
    case "help":
    case "--help":
    case "-h":
      return cmdHelp();
    default:
      throw new Error(`unknown command: ${command}\n\nRun \`npm run agent -- help\`.`);
  }
}

main().catch((error) => {
  console.error(`${red("✗")} ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
