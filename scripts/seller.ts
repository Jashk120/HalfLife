import { readConfig } from "@halflife/core";
import { ensureSeeded, ingestDataset, listDatasets } from "@halflife/core/server";

const intervalMs = Number(process.env.SELLER_INTERVAL_MS ?? "20000");
const force = process.env.SELLER_FORCE === "1";
const config = readConfig();
await ensureSeeded(config);

const seller = config.seller?.accountId ?? config.buyer?.accountId;
if (!seller) throw new Error("set HALFLIFE_SELLER_ACCOUNT_ID/PRIVATE_KEY");

const datasets = await listDatasets(config);
console.log(`seller ${seller} | ${datasets.length} feed(s) | interval ${intervalMs}ms | force=${force}`);
console.log(`network ${config.network} · asset ${config.asset.symbol} (${config.asset.id})`);

let running = true;
process.on("SIGINT", () => {
  running = false;
  console.log("\nstopping seller loop");
});

while (running) {
  for (const dataset of datasets) {
    try {
      const result = await ingestDataset(dataset.id, { force, publisher: seller }, config);
      const stamp = new Date().toISOString();
      console.log(
        result.posted
          ? `${stamp} ds=${dataset.id} ${dataset.slug} value=${result.display} action=posted snapshot=#${result.snapshotId} hash=${result.payloadHash.slice(0, 10)}`
          : `${stamp} ds=${dataset.id} ${dataset.slug} value=${result.display} action=skip (${result.reason})`,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 200) : String(error);
      console.log(`${new Date().toISOString()} ds=${dataset.id} ${dataset.slug} action=error ${reason}`);
    }
  }
  if (!running) break;
  await new Promise((resolve) => setTimeout(resolve, intervalMs));
}
