import { formatAmount, readConfig, requireBuyer, requireSeller } from "@halflife/core";
import { healthState, listDatasets, listLedger, listSnapshots } from "@halflife/core/server";

const config = readConfig();
requireBuyer(config);
requireSeller(config);
const health = await healthState(config);
const [datasets, snapshots, ledger] = await Promise.all([
  listDatasets(config),
  listSnapshots({ limit: 1000 }, config),
  listLedger({ limit: 1000 }, config),
]);

console.log(`network      ${health.network}`);
console.log(`facilitator  ${health.facilitator.url}`);
console.log(`             hedera=${health.facilitator.hedera} feePayer=${health.facilitator.feePayer ?? "—"} ${health.facilitator.error ?? ""}`);
console.log(`asset        ${health.asset.symbol} ${health.asset.id} (${health.asset.decimals} dp)`);
console.log(`buyer        ${health.buyer?.accountId} hbar=${health.buyer?.hbar} asset=${health.buyer?.asset} associated=${health.buyer?.associated}`);
console.log(`seller       ${health.seller?.accountId} hbar=${health.seller?.hbar} asset=${health.seller?.asset} associated=${health.seller?.associated}`);
console.log(`data         ${datasets.length} datasets · ${snapshots.length} snapshots · ${ledger.length} purchases`);
console.log(`quote TTL    ${config.quoteTtlSeconds}s · demand ${config.demandEnabled ? "ON" : "OFF"}`);
console.log(`guard        per-buy ${formatAmount(config.maxBuyAtomic, config.asset.decimals)} · hourly ${formatAmount(config.hourlyBudgetAtomic, config.asset.decimals)}`);

const fresh = snapshots.filter((snapshot) => snapshot.fresh).length;
console.log(`fresh        ${fresh}/${snapshots.length}`);

const problems: string[] = [];
if (!health.facilitator.hedera) problems.push("facilitator does not advertise hedera exact");
if (!health.buyer?.associated) problems.push("buyer is not associated with the asset");
if (!health.seller?.associated) problems.push("seller is not associated with the asset");
if (fresh === 0) problems.push("no fresh snapshots; run npm run ingest");
if (problems.length > 0) {
  console.error(`\nPROBLEMS:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log("\nOK");
