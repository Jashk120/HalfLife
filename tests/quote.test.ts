import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { HalflifeConfig } from "../lib/src/env.ts";
import { HalflifeError } from "../lib/src/server/errors.ts";
import {
  checkBuy,
  ensureSeeded,
  listLedger,
  nowSec,
  postSnapshot,
  quoteSnapshot,
  recordPurchase,
} from "../lib/src/server/store.ts";

let config: HalflifeConfig;
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "halflife-test-"));
  config = {
    network: "hedera:testnet",
    facilitatorUrl: "http://127.0.0.1:9", // unreachable: quotes must still work
    publicBaseUrl: "http://localhost:3000",
    asset: { id: "0.0.1", symbol: "HLFUSD", decimals: 6 },
    buyer: { accountId: "0.0.2", privateKey: "0x01" },
    seller: { accountId: "0.0.3", privateKey: "0x02" },
    quoteTtlSeconds: 300,
    quoteFutureSkewSeconds: 5,
    demandEnabled: false,
    dataDir: dir,
    allowedDatasets: new Set(["1", "2", "3", "4"]),
    maxBuyAtomic: 5_000_000n,
    hourlyBudgetAtomic: 50_000_000n,
    hbarUsd: 0.2,
  };
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function post(datasetId: string, observedAt: number, marker: string): Promise<string> {
  const result = await postSnapshot(
    {
      datasetId,
      canonical: JSON.stringify({ marker }),
      metaBlock: "1",
      observedAt,
      force: true,
    },
    config,
  );
  if (!result.snapshot) throw new Error("snapshot was not posted");
  return result.snapshot.id;
}

describe("order book and quotes", () => {
  it("seeds four demo datasets once", async () => {
    const first = await ensureSeeded(config);
    const second = await ensureSeeded(config);
    expect(first).toHaveLength(4);
    expect(second).toHaveLength(4);
  });

  it("freezes a quote at ?at= and is deterministic across calls", async () => {
    const at = nowSec() - 200;
    const id = await post("1", at - 100, "freeze");
    const a = await quoteSnapshot(id, at, config, "pay");
    const b = await quoteSnapshot(id, at, config, "pay");
    expect(a.quoteAt).toBe(at);
    expect(a.priceAtomic).toBe(b.priceAtomic);
    expect(a.ageSeconds).toBe(100);
    expect(a.payUrl).toContain(`/api/data/${id}?at=${at}`);
  });

  it("never prices younger than the snapshot's observedAt", async () => {
    const observedAt = nowSec() - 100;
    const id = await post("1", observedAt, "clamp");
    const quote = await quoteSnapshot(id, observedAt - 500, config, "quote");
    expect(quote.quoteAt).toBe(observedAt);
    expect(quote.ageSeconds).toBe(0);
    expect(BigInt(quote.priceAtomic)).toBe(2_000_000n);
  });

  it("rejects a future quote timestamp", async () => {
    const id = await post("1", nowSec() - 100, "future");
    await expect(quoteSnapshot(id, nowSec() + 60, config, "quote")).rejects.toMatchObject({
      status: 400,
      code: "QUOTE_IN_FUTURE",
    });
  });

  it("rejects an expired quote", async () => {
    const observedAt = nowSec() - 1_000;
    const id = await post("1", observedAt, "expired");
    await expect(quoteSnapshot(id, nowSec() - 400, config, "quote")).rejects.toMatchObject({
      status: 400,
      code: "QUOTE_EXPIRED",
    });
  });

  it("returns 410 for a stale snapshot without a payment challenge", async () => {
    const id = await post("1", nowSec() - 4_000, "stale");
    await expect(quoteSnapshot(id, nowSec(), config, "quote")).rejects.toMatchObject({
      status: 410,
      code: "STALE",
    });
  });

  it("returns 404 for a missing snapshot", async () => {
    await expect(quoteSnapshot("999999", undefined, config, "quote")).rejects.toBeInstanceOf(HalflifeError);
  });
});

describe("ledger and guard", () => {
  it("deduplicates a settlement by transaction id", async () => {
    const first = await recordPurchase(
      {
        snapshotId: "1",
        datasetId: "1",
        payer: "0.0.2",
        age: 10,
        price: "1000000",
        asset: "0.0.1",
        network: "hedera:testnet",
        transactionId: "0.0.9@1.2",
        quoteAt: nowSec() - 10,
        payloadHash: "0xabc",
      },
      config,
    );
    const second = await recordPurchase(
      {
        snapshotId: "1",
        datasetId: "1",
        payer: "0.0.2",
        age: 10,
        price: "1000000",
        asset: "0.0.1",
        network: "hedera:testnet",
        transactionId: "0.0.9@1.2",
        quoteAt: nowSec() - 10,
        payloadHash: "0xabc",
      },
      config,
    );
    expect(second.id).toBe(first.id);
    expect((await listLedger({ limit: 100 }, config)).filter((row) => row.transactionId === "0.0.9@1.2")).toHaveLength(1);
  });

  it("enforces the allowlist and per-buy cap", async () => {
    expect(await checkBuy("1", 1_000_000n, config)).toEqual({ ok: true });
    expect(await checkBuy("99", 1_000_000n, config)).toMatchObject({ ok: false, status: 403 });
    expect(await checkBuy("1", 9_000_000n, config)).toMatchObject({ ok: false, code: "MAX_BUY_EXCEEDED" });
  });
});
