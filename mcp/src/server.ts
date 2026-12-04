import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { z } from "zod";

import { formatAmount, parseAmount, price as computePrice } from "@halflife/core";

const BASE_URL = (
  process.env.HALFLIFE_BASE_URL ??
  process.env.HALFLIFE_PUBLIC_BASE_URL ??
  "http://localhost:3000"
).replace(/\/$/, "");
const NETWORK = process.env.HALFLIFE_NETWORK ?? "hedera:testnet";

export const SERVER_NAME = "halflife-mcp";
export const SERVER_VERSION = "0.2.0";
export const PROTOCOL_VERSION = "2025-11-25";

type MarketSnapshot = {
  id: string;
  datasetId: string;
  seller: string;
  age: number;
  price: string;
  priceAtomic: string;
  fresh: boolean;
  limit: number;
  observedAt: number;
  payloadHash: string;
  status: string;
  curve: { p0: string; floor: string; aMax: number; halfLife: number; halving: boolean };
  demandParams: { baseline: string; k: string; maxMult: string };
};
type MarketDataset = {
  id: string;
  slug: string;
  name: string;
  symbol: string;
  schema: string;
  source: string;
  payee: string;
  publisher: string;
  maxAge: number;
  active: boolean;
  curve: { p0: string; floor: string; aMax: number; halfLife: number; halving: boolean };
  demandParams: { baseline: string; k: string; maxMult: string };
  snapshots: MarketSnapshot[];
  bestPrice: string | null;
  freshCount: number;
  effectiveDemand: string;
};
type Market = {
  network: string;
  chainName: string;
  facilitatorUrl: string;
  feePayer: string | null;
  asset: { id: string; symbol: string; decimals: number };
  quoteTtlSeconds: number;
  datasets: MarketDataset[];
  buyer: { accountId: string; balance: string; hbar: string } | null;
  seller: { accountId: string; balance: string; hbar: string } | null;
  serverTime: number;
};

type Quote = {
  ok: true;
  snapshotId: string;
  datasetId: string;
  feed: string;
  name: string;
  ageSeconds: number;
  quoteAt: number;
  expiresAt: number;
  priceAtomic: string;
  priceUsd: string;
  asset: { id: string; symbol: string; decimals: number };
  network: string;
  payTo: string;
  facilitator: string;
  feePayer: string | null;
  payUrl: string;
  fresh: boolean;
  maxAge: number;
  observedAt: number;
  payloadHash: string;
  quoteId: string;
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE_URL}${path}`, {
    cache: "no-store",
    ...init,
    headers: { ...(init?.headers ?? {}) },
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!response.ok) {
    const message =
      typeof body === "object" && body !== null && "error" in body
        ? String((body as { error?: unknown }).error)
        : `HTTP ${response.status}`;
    throw new Error(message);
  }
  return body as T;
}

async function market(): Promise<Market> {
  return api<Market>("/api/market");
}

async function quote(snapshotId: string, at?: number): Promise<Quote> {
  return api<Quote>(`/api/quote/${encodeURIComponent(snapshotId)}${at ? `?at=${at}` : ""}`);
}

function text(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

function errPayload(tool: string, error: unknown) {
  return text({ ok: false, tool, error: error instanceof Error ? error.message : String(error) });
}

function toId(value: string | number | bigint): string {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") return String(Math.trunc(value));
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) throw new Error(`invalid id: ${value}`);
  return trimmed;
}

function serializeDataset(dataset: MarketDataset) {
  return {
    id: dataset.id,
    feed: dataset.slug,
    name: dataset.name,
    symbol: dataset.symbol,
    source: dataset.source,
    schema: dataset.schema,
    payee: dataset.payee,
    publisher: dataset.publisher,
    maxAge: dataset.maxAge,
    maxAgeSeconds: dataset.maxAge,
    active: dataset.active,
    curve: dataset.curve,
    demand: dataset.demandParams,
    freshSnapshotCount: dataset.freshCount,
    bestPrice: dataset.bestPrice,
    effectiveDemand: dataset.effectiveDemand,
  };
}

export const TOOL_CATALOG = [
  { name: "health", description: "Hedera/x402 health: facilitator, fee payer, accounts, balances, counts." },
  { name: "list_datasets", description: "List all datasets with fresh snapshot count and best (cheapest fresh) price." },
  { name: "get_dataset", description: "Get full detail for one dataset by datasetId." },
  {
    name: "get_curve",
    description: "Get a dataset's pricing basis plus 24 sampled {age, price} points from 0 to maxAge.",
  },
  { name: "quote", description: "Free x402 quote for a snapshot: exact immutable ?at= price, payTo, asset, feePayer, payUrl." },
  { name: "list_snapshots", description: "List snapshots, optionally filtered by dataset and freshness." },
  {
    name: "get_payment_challenge",
    description: "Fetch the raw HTTP 402 PAYMENT-REQUIRED challenge for a snapshot (scheme, network, amount, asset, payTo, feePayer).",
  },
  {
    name: "buy",
    description: "Execute a REAL x402 purchase of a snapshot on Hedera, bounded by maxPrice (display units). Requires the app's buyer key.",
  },
  { name: "verify_purchase", description: "Check the purchase ledger for a snapshot, optionally filtered by Hedera payer account." },
  { name: "get_books", description: "Recent x402 purchases with Hedera transaction ids and HashScan links." },
] as const;

export function buildServer(): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  type ToolTextResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
  function registerToolLoose(
    name: string,
    config: { description: string; inputSchema: Record<string, z.ZodTypeAny> },
    handler: (args: Record<string, unknown>) => Promise<ToolTextResult>,
  ): void {
    const register = server.registerTool.bind(server) as (
      name: string,
      config: { description: string; inputSchema: Record<string, z.ZodTypeAny> },
      handler: (args: Record<string, unknown>) => Promise<ToolTextResult>,
    ) => unknown;
    register(name, config, handler);
  }

  // 1. health
  registerToolLoose(TOOL_CATALOG[0].name, { description: TOOL_CATALOG[0].description, inputSchema: {} }, async () => {
    try {
      return text({ ok: true, chainId: NETWORK, health: await api("/api/health") });
    } catch (error) {
      return errPayload("health", error);
    }
  });

  // 2. list_datasets
  registerToolLoose(TOOL_CATALOG[1].name, { description: TOOL_CATALOG[1].description, inputSchema: {} }, async () => {
    try {
      const state = await market();
      return text({
        ok: true,
        network: state.network,
        asset: state.asset,
        facilitator: state.facilitatorUrl,
        feePayer: state.feePayer,
        count: state.datasets.length,
        datasets: state.datasets.map(serializeDataset),
      });
    } catch (error) {
      return errPayload("list_datasets", error);
    }
  });

  // 3. get_dataset
  registerToolLoose(
    TOOL_CATALOG[2].name,
    { description: TOOL_CATALOG[2].description, inputSchema: { datasetId: z.coerce.string().describe("Dataset id") } },
    async (args) => {
      try {
        const state = await market();
        const dataset = state.datasets.find((entry) => entry.id === toId(String(args.datasetId)));
        if (!dataset) throw new Error(`dataset ${String(args.datasetId)} not found`);
        return text({ ok: true, network: state.network, asset: state.asset, dataset: serializeDataset(dataset) });
      } catch (error) {
        return errPayload("get_dataset", error);
      }
    },
  );

  // 4. get_curve
  registerToolLoose(
    TOOL_CATALOG[3].name,
    { description: TOOL_CATALOG[3].description, inputSchema: { datasetId: z.coerce.string().describe("Dataset id") } },
    async (args) => {
      try {
        const state = await market();
        const dataset = state.datasets.find((entry) => entry.id === toId(String(args.datasetId)));
        if (!dataset) throw new Error(`dataset ${String(args.datasetId)} not found`);
        const decimals = state.asset.decimals;
        const curve = {
          p0: parseAmount(dataset.curve.p0, decimals),
          floor: parseAmount(dataset.curve.floor, decimals),
          aMax: BigInt(dataset.curve.aMax),
          halfLife: BigInt(dataset.curve.halfLife),
          halving: dataset.curve.halving,
        };
        const demandParams = {
          baseline: BigInt(dataset.demandParams.baseline),
          k: BigInt(dataset.demandParams.k),
          maxMult: BigInt(dataset.demandParams.maxMult),
        };
        const demand = BigInt(dataset.effectiveDemand);
        const N = 24;
        const samples = Array.from({ length: N }, (_, index) => {
          const age = dataset.maxAge === 0 ? 0 : Math.round((dataset.maxAge * index) / (N - 1));
          const value = computePrice(curve, demandParams, BigInt(age), demand);
          return { ageSeconds: age, priceAtomic: value.toString(), price: formatAmount(value, decimals) };
        });
        return text({
          ok: true,
          datasetId: dataset.id,
          feed: dataset.slug,
          mode: dataset.curve.halving ? "halving" : "linear",
          curve: dataset.curve,
          demand: dataset.demandParams,
          effectiveDemand: dataset.effectiveDemand,
          maxAge: dataset.maxAge,
          asset: state.asset,
          samples,
        });
      } catch (error) {
        return errPayload("get_curve", error);
      }
    },
  );

  // 5. quote
  registerToolLoose(
    TOOL_CATALOG[4].name,
    {
      description: TOOL_CATALOG[4].description,
      inputSchema: {
        snapshotId: z.coerce.string().describe("Snapshot id"),
        at: z.coerce.number().int().positive().optional().describe("Optional quote unix timestamp (freezes the price)"),
      },
    },
    async (args) => {
      try {
        const value = await quote(toId(String(args.snapshotId)), args.at === undefined ? undefined : Number(args.at));
        return text({ ok: true, quote: value });
      } catch (error) {
        return errPayload("quote", error);
      }
    },
  );

  // 6. list_snapshots
  registerToolLoose(
    TOOL_CATALOG[5].name,
    {
      description: TOOL_CATALOG[5].description,
      inputSchema: {
        datasetId: z.coerce.string().optional().describe("Optional dataset id filter"),
        onlyFresh: z.boolean().optional().describe("Only fresh snapshots (default true)"),
        limit: z.number().int().positive().max(500).optional().describe("Max snapshots (default 50)"),
      },
    },
    async (args) => {
      try {
        const state = await market();
        const datasetId = args.datasetId === undefined ? undefined : toId(String(args.datasetId));
        const onlyFresh = args.onlyFresh === undefined ? true : Boolean(args.onlyFresh);
        const limit = args.limit === undefined ? 50 : Number(args.limit);
        const snapshots = state.datasets
          .filter((dataset) => (datasetId ? dataset.id === datasetId : true))
          .flatMap((dataset) =>
            dataset.snapshots.map((snapshot) => ({
              id: snapshot.id,
              datasetId: dataset.id,
              feed: dataset.slug,
              age: snapshot.age,
              price: snapshot.price,
              priceAtomic: snapshot.priceAtomic,
              fresh: snapshot.fresh,
              limit: snapshot.limit,
              observedAt: snapshot.observedAt,
              seller: snapshot.seller,
              status: snapshot.status,
              payloadHash: snapshot.payloadHash,
            })),
          )
          .filter((snapshot) => (onlyFresh ? snapshot.fresh : true))
          .sort((a, b) => Number(b.id) - Number(a.id))
          .slice(0, limit);
        return text({ ok: true, network: state.network, asset: state.asset, count: snapshots.length, snapshots });
      } catch (error) {
        return errPayload("list_snapshots", error);
      }
    },
  );

  // 7. get_payment_challenge
  registerToolLoose(
    TOOL_CATALOG[6].name,
    {
      description: TOOL_CATALOG[6].description,
      inputSchema: { snapshotId: z.coerce.string().describe("Snapshot id") },
    },
    async (args) => {
      try {
        const q = await quote(toId(String(args.snapshotId)));
        const response = await fetch(q.payUrl, { cache: "no-store" });
        const header = response.headers.get("payment-required");
        if (response.status !== 402 || !header) {
          throw new Error(`expected HTTP 402 with PAYMENT-REQUIRED, got ${response.status}`);
        }
        return text({ ok: true, status: 402, challenge: decodePaymentRequiredHeader(header), quote: q });
      } catch (error) {
        return errPayload("get_payment_challenge", error);
      }
    },
  );

  // 8. buy
  registerToolLoose(
    TOOL_CATALOG[7].name,
    {
      description: TOOL_CATALOG[7].description,
      inputSchema: {
        snapshotId: z.coerce.string().describe("Snapshot id to buy"),
        maxPrice: z.string().optional().describe("Max price in display units (e.g. '1.25'); defaults to the current quote"),
      },
    },
    async (args) => {
      try {
        const body: Record<string, unknown> = { snapshotId: toId(String(args.snapshotId)) };
        if (args.maxPrice !== undefined) body.maxPriceUsd = String(args.maxPrice);
        const result = await api("/api/buy", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return text({ ok: true, purchase: result });
      } catch (error) {
        return errPayload("buy", error);
      }
    },
  );

  // 9. verify_purchase
  registerToolLoose(
    TOOL_CATALOG[8].name,
    {
      description: TOOL_CATALOG[8].description,
      inputSchema: {
        snapshotId: z.coerce.string().describe("Snapshot id"),
        buyer: z.string().optional().describe("Optional Hedera payer account id (0.0.x)"),
      },
    },
    async (args) => {
      try {
        const params = new URLSearchParams({ snapshotId: toId(String(args.snapshotId)) });
        if (args.buyer !== undefined) params.set("buyer", String(args.buyer));
        const result = (await api(`/api/books?${params.toString()}`)) as {
          purchases: Array<{ transactionId: string }>;
        };
        return text({
          ok: true,
          snapshotId: toId(String(args.snapshotId)),
          found: result.purchases.length > 0,
          count: result.purchases.length,
          receipts: result.purchases,
        });
      } catch (error) {
        return errPayload("verify_purchase", error);
      }
    },
  );

  // 10. get_books
  registerToolLoose(
    TOOL_CATALOG[9].name,
    {
      description: TOOL_CATALOG[9].description,
      inputSchema: { limit: z.number().int().positive().max(200).optional().describe("Max entries (default 50)") },
    },
    async (args) => {
      try {
        const limit = args.limit === undefined ? 50 : Number(args.limit);
        return text({ ok: true, books: await api(`/api/books?limit=${limit}`) });
      } catch (error) {
        return errPayload("get_books", error);
      }
    },
  );

  return server;
}

function useHttpTransport(): boolean {
  if (process.argv.includes("--http")) return true;
  return (process.env.MCP_TRANSPORT ?? "stdio").toLowerCase() === "http";
}

function readHttpBody(request: import("node:http").IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (chunks.length === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function originAllowed(origin: string, allowlist: string[]): boolean {
  if (allowlist.includes(origin)) return true;
  if (allowlist.length > 0) return false;
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

async function runHttp(): Promise<void> {
  const host = process.env.MCP_HTTP_HOST ?? "127.0.0.1";
  const port = Number(process.env.MCP_HTTP_PORT ?? "4100");
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const allowedOrigins = (process.env.MCP_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  const httpServer = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", `http://${host}:${port}`);
      const method = (request.method ?? "GET").toUpperCase();
      const origin = request.headers.origin;

      if (typeof origin === "string" && !originAllowed(origin, allowedOrigins)) {
        response.writeHead(403, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Origin not allowed" } }));
        return;
      }

      response.setHeader("Access-Control-Allow-Origin", typeof origin === "string" ? origin : "*");
      response.setHeader("Vary", "Origin");
      response.setHeader("Access-Control-Allow-Headers", "content-type, mcp-session-id, mcp-protocol-version");
      response.setHeader("Access-Control-Expose-Headers", "mcp-session-id");
      response.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      if (method === "OPTIONS") {
        response.writeHead(204).end();
        return;
      }

      if (method === "GET" && url.pathname === "/health") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ healthy: true, name: SERVER_NAME, version: SERVER_VERSION, network: NETWORK, baseUrl: BASE_URL }));
        return;
      }

      if (method === "GET" && url.pathname === "/.well-known/mcp.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            name: SERVER_NAME,
            description: "Halflife: staleness-priced data paid with x402 on Hedera.",
            version: SERVER_VERSION,
            protocolVersion: PROTOCOL_VERSION,
            transport: { type: "streamable-http", url: `http://${host}:${port}/mcp` },
            tools: TOOL_CATALOG.map((tool) => ({ name: tool.name, description: tool.description })),
            network: NETWORK,
            market: BASE_URL,
            docs: `Connect an MCP client to http://${host}:${port}/mcp. Tools: ${TOOL_CATALOG.map((tool) => tool.name).join(", ")}.`,
          }),
        );
        return;
      }

      if (url.pathname !== "/mcp") {
        response.writeHead(404).end("not found");
        return;
      }
      if (method !== "POST" && method !== "GET" && method !== "DELETE") {
        response.writeHead(405).end("method not allowed");
        return;
      }

      if (method === "POST") {
        let body: unknown;
        try {
          body = await readHttpBody(request);
        } catch {
          response.writeHead(400).end("invalid JSON body");
          return;
        }
        const header = request.headers["mcp-session-id"];
        const sid = Array.isArray(header) ? header[0] : header;
        const existing = sid ? transports.get(sid) : undefined;
        if (existing) {
          await existing.handleRequest(request, response, body);
          return;
        }
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id: string) => {
            transports.set(id, transport);
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) transports.delete(transport.sessionId);
        };
        const sdkServer = buildServer();
        await sdkServer.connect(transport);
        await transport.handleRequest(request, response, body);
        return;
      }

      const header = request.headers["mcp-session-id"];
      const sid = Array.isArray(header) ? header[0] : header;
      const existing = sid ? transports.get(sid) : undefined;
      if (!existing) {
        response.writeHead(400).end("missing or unknown mcp-session-id");
        return;
      }
      await existing.handleRequest(request, response);
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      try {
        response.end(error instanceof Error ? error.message : String(error));
      } catch {
        /* already closed */
      }
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(port, host, resolve));
  console.error(`halflife-mcp listening (streamable-http) at http://${host}:${port}/mcp`);
}

async function main(): Promise<void> {
  if (useHttpTransport()) {
    await runHttp();
    return;
  }
  const transport = new StdioServerTransport();
  await buildServer().connect(transport);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
