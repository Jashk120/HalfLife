import { appendJsonl, decisionsPath, loadState, resetDaily, saveState } from "./paths.ts";
import type { CycleRecord } from "./types.ts";

export function currentState() {
  return resetDaily(loadState());
}

export function recordCycle(record: CycleRecord) {
  const state = resetDaily(loadState());
  state.cycles += 1;
  state.lastCycleAt = record.finishedAt;
  state.last = record;
  state.daily.dataSpendUsd = (Number(state.daily.dataSpendUsd) + record.purchases.reduce((sum, purchase) => sum + Number(purchase.priceUsd), 0)).toFixed(6);
  if (record.execution) {
    state.daily.spentHbar = (Number(state.daily.spentHbar) + record.execution.stakeHbar).toFixed(8);
    state.markets.push({
      id: record.execution.marketId,
      question: record.question,
      side: record.execution.side,
      stakeHbar: record.execution.stakeHbar.toFixed(8),
      transactionId: record.execution.transactionId,
      at: record.finishedAt,
    });
  }
  saveState(state);
  appendJsonl(decisionsPath(), record);
  return state;
}
