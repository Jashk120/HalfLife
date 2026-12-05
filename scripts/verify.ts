import { readConfig } from "@halflife/core";
import { verifySnapshot } from "@halflife/core/server";

const id = process.argv[2];
if (!id || !/^\d+$/.test(id)) {
  console.error("usage: tsx scripts/verify.ts <snapshotId>");
  process.exit(1);
}

const result = await verifySnapshot(id, readConfig());
console.log(`snapshot=${result.snapshotId} dataset=${result.datasetId} source=${result.source}`);
console.log(`committedHash=${result.payloadHash}`);
console.log(`localHash=${result.localHash}`);
console.log(`observedAt=${new Date(result.observedAt * 1000).toISOString()} age=${result.ageSeconds}s`);
console.log(`${result.status}: ${result.detail}`);
if (result.status === "MISMATCH") process.exit(1);
