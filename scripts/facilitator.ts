/**
 * Optional self-hosted x402 facilitator for Hedera.
 *
 * The public https://x402.org/facilitator covers hedera:testnet. Use this for
 * mainnet, or to own the fee payer. It needs a funded Hedera account for gas:
 *
 *   HEDERA_FACILITATOR_ACCOUNT_ID=0.0.x
 *   HEDERA_FACILITATOR_PRIVATE_KEY=0x...
 *   HALFLIFE_NETWORK=hedera:mainnet
 *   FACILITATOR_PORT=4021
 *
 * Run: npm run facilitator
 * Then set HALFLIFE_FACILITATOR_URL=http://127.0.0.1:4021
 */
import { createServer } from "node:http";

import { x402Facilitator } from "@x402/core/facilitator";
import { readConfig } from "@halflife/core";
import {
  PrivateKey,
  createHederaClient,
  createHederaPreflightTransfer,
  createHederaSignAndSubmitTransaction,
  createHederaVerifyPayerSignature,
} from "@x402/hedera";
import { ExactHederaScheme, type HederaFacilitatorConfig } from "@x402/hedera/exact/facilitator";

const config = readConfig();
const accountId = process.env.HEDERA_FACILITATOR_ACCOUNT_ID?.trim();
const privateKey = process.env.HEDERA_FACILITATOR_PRIVATE_KEY?.trim();
const port = Number(process.env.FACILITATOR_PORT ?? "4021");
if (!accountId || !privateKey) {
  console.error("set HEDERA_FACILITATOR_ACCOUNT_ID and HEDERA_FACILITATOR_PRIVATE_KEY");
  process.exit(1);
}
const key = PrivateKey.fromStringECDSA(privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`);
const signer = {
  getAddresses: () => [accountId],
  signAndSubmitTransaction: createHederaSignAndSubmitTransaction(
    (network: string) => createHederaClient(network),
    key,
  ),
  verifyPayerSignature: createHederaVerifyPayerSignature(),
  preflightTransfer: createHederaPreflightTransfer(),
};

const facilitator = new x402Facilitator().register(
  config.network as `${string}:${string}`,
  new ExactHederaScheme(signer, { aliasPolicy: "reject" } satisfies HederaFacilitatorConfig),
);

function readBody(request: import("node:http").IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2_000_000) {
        reject(new Error("body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function send(response: import("node:http").ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET,POST,OPTIONS",
  });
  response.end(JSON.stringify(body));
}

const server = createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
    if (request.method === "OPTIONS") return send(response, 204, null);
    if (request.method === "GET" && url.pathname === "/supported") {
      return send(response, 200, facilitator.getSupported());
    }
    if (request.method === "GET" && url.pathname === "/health") {
      return send(response, 200, { ok: true, network: config.network, feePayer: accountId });
    }
    if (request.method === "POST" && (url.pathname === "/verify" || url.pathname === "/settle")) {
      const body = (await readBody(request)) as {
        paymentPayload?: Parameters<typeof facilitator.verify>[0];
        paymentRequirements?: Parameters<typeof facilitator.verify>[1];
      };
      if (!body.paymentPayload || !body.paymentRequirements) {
        return send(response, 400, { error: "paymentPayload and paymentRequirements are required" });
      }
      const result =
        url.pathname === "/verify"
          ? await facilitator.verify(body.paymentPayload, body.paymentRequirements)
          : await facilitator.settle(body.paymentPayload, body.paymentRequirements);
      return send(response, 200, result);
    }
    send(response, 404, { error: "not found" });
  })().catch((error: unknown) => {
    send(response, 500, { error: error instanceof Error ? error.message : String(error) });
  });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`halflife facilitator on http://127.0.0.1:${port}`);
  console.log(`network ${config.network} · feePayer ${accountId}`);
});
