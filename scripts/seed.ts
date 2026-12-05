import { readConfig } from "@halflife/core";
import { ensureSeeded } from "@halflife/core/server";

const config = readConfig();
const datasets = await ensureSeeded(config);
console.log(`network ${config.network} · asset ${config.asset.symbol} (${config.asset.id})`);
for (const dataset of datasets) {
  console.log(
    [
      `#${dataset.id}`,
      dataset.slug,
      `source=${dataset.source}`,
      `p0=${dataset.curve.p0}`,
      `floor=${dataset.curve.floor}`,
      `maxAge=${dataset.maxAge}s`,
      `payee=${dataset.payee}`,
    ].join(" | "),
  );
}
