import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = process.env.MCP_URL ?? "http://127.0.0.1:4100/mcp";
const client = new Client({ name: "halflife-smoke", version: "0.2.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(url)));

function payload(result: unknown): Record<string, unknown> | null {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  const text = content.find((part) => part.type === "text")?.text;
  if (!text) return null;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const body = payload(result);
  if (!body) throw new Error(`${name} returned no JSON`);
  if (body.ok === false) throw new Error(`${name}: ${String(body.error)}`);
  return body;
}

const health = await call("health");
console.log("health:", JSON.stringify(health.health));

const datasets = await call("list_datasets");
const list = datasets.datasets as Array<{ id: string; feed: string; freshSnapshotCount: number; bestPrice: string | null }>;
console.log(`datasets: ${list.length}`);
for (const dataset of list) console.log(`  #${dataset.id} ${dataset.feed} fresh=${dataset.freshSnapshotCount} best=${dataset.bestPrice ?? "—"}`);

const snapshots = await call("list_snapshots", { onlyFresh: true, limit: 10 });
const snap = (snapshots.snapshots as Array<{ id: string; feed: string; age: number; price: string }>)[0];
if (!snap) throw new Error("no fresh snapshots; run npm run ingest");
console.log(`snapshot: #${snap.id} ${snap.feed} age=${snap.age}s price=${snap.price}`);

const quote = await call("quote", { snapshotId: snap.id });
console.log("quote:", JSON.stringify(quote.quote, null, 2).slice(0, 800));

const challenge = await call("get_payment_challenge", { snapshotId: snap.id });
console.log("402 accepts:", JSON.stringify((challenge.challenge as { accepts: unknown }).accepts, null, 2));

if (process.env.MCP_SMOKE_BUY === "1") {
  const purchase = await call("buy", { snapshotId: snap.id });
  console.log("purchase:", JSON.stringify(purchase.purchase, null, 2).slice(0, 1200));
}

await client.close();
console.log("\nMCP SMOKE OK");
