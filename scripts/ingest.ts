import { readConfig } from "@halflife/core";
import { ensureSeeded, ingestDataset, listDatasets } from "@halflife/core/server";

const args = new Set(process.argv.slice(2));
const force = args.has("--force");
const only = [...args].find((arg) => /^\d+$/.test(arg));

const config = readConfig();
await ensureSeeded(config);
const datasets = await listDatasets(config);
const targets = only ? datasets.filter((dataset) => dataset.id === only) : datasets;
if (targets.length === 0) {
  console.error(only ? `dataset ${only} not found` : "no datasets");
  process.exit(1);
}

let failures = 0;
for (const dataset of targets) {
  try {
    const result = await ingestDataset(dataset.id, { force }, config);
    console.log(
      [
        `ds=${result.datasetId}`,
        result.feed,
        `observedAt=${new Date(result.observedAt * 1000).toISOString()}`,
        `age=${result.ageSeconds}s`,
        `source=${result.sourceLabel}`,
        `value=${result.display}`,
        `hash=${result.payloadHash.slice(0, 10)}…`,
        result.posted ? `POSTED snapshot=#${result.snapshotId}` : `SKIP (${result.reason})`,
      ].join(" | "),
    );
  } catch (error) {
    failures += 1;
    console.error(`ds=${dataset.id} ${dataset.slug} ERROR: ${error instanceof Error ? error.message : String(error)}`);
  }
}
if (failures === targets.length) process.exit(1);
