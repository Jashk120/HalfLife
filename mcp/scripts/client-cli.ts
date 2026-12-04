import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = process.env.MCP_URL ?? "http://127.0.0.1:4100/mcp";
const client = new Client({ name: "halflife-cli", version: "0.2.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(url)));

const tool = process.argv[2];
const rawArgs = process.argv[3];

function printResult(result: unknown): void {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  for (const part of content) {
    if (part.type === "text" && part.text) {
      try {
        console.log(JSON.stringify(JSON.parse(part.text), null, 2));
      } catch {
        console.log(part.text);
      }
    }
  }
}

if (!tool) {
  const tools = await client.listTools();
  console.log(`connected to ${url}`);
  for (const entry of tools.tools) console.log(`- ${entry.name}: ${entry.description ?? ""}`);
} else {
  const args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  printResult(await client.callTool({ name: tool, arguments: args }));
}

await client.close();
