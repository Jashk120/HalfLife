import { describe, expect, it } from "vitest";

import {
  SCALE,
  decay,
  decayHalving,
  decayLinear,
  demandMultiplier,
  demandOf,
  formatAmount,
  parseAmount,
  price,
  recordAccess,
  validateParams,
} from "../lib/src/price.ts";

const linear = { p0: 2_000_000n, floor: 200_000n, aMax: 86_400n, halfLife: 3_600n, halving: false };
const halving = { p0: 2_000_000n, floor: 200_000n, aMax: 86_400n, halfLife: 3_600n, halving: true };
const demandOff = { baseline: 0n, k: 0n, maxMult: SCALE };

describe("decay", () => {
  it("linear reaches the floor at aMax and stays there", () => {
    expect(decayLinear(2_000_000n, 200_000n, 86_400n, 86_400n)).toBe(200_000n);
    expect(decayLinear(2_000_000n, 200_000n, 200_000n, 86_400n)).toBe(200_000n);
  });

  it("linear matches the 12h worked example (2.00 -> 1.10)", () => {
    expect(decayLinear(2_000_000n, 200_000n, 43_200n, 86_400n)).toBe(1_100_000n);
  });

  it("halving is continuous and interpolates inside a period", () => {
    expect(decayHalving(2_000_000n, 200_000n, 0n, 3_600n)).toBe(2_000_000n);
    expect(decayHalving(2_000_000n, 200_000n, 1_800n, 3_600n)).toBe(1_500_000n);
    expect(decayHalving(2_000_000n, 200_000n, 3_600n, 3_600n)).toBe(1_000_000n);
  });

  it("halving never goes below the floor", () => {
    expect(decayHalving(2_000_000n, 200_000n, 10n ** 9n, 3_600n)).toBe(200_000n);
  });

  it("dispatches by curve mode", () => {
    expect(decay(linear, 43_200n)).toBe(1_100_000n);
    expect(decay(halving, 1_800n)).toBe(1_500_000n);
  });
});

describe("demand", () => {
  it("is exactly 1x at or below baseline and caps at maxMult", () => {
    expect(demandMultiplier(0n, demandOff)).toBe(SCALE);
    expect(demandMultiplier(10n, { baseline: 10n, k: SCALE / 20n, maxMult: 2n * SCALE })).toBe(SCALE);
    expect(demandMultiplier(14n, { baseline: 10n, k: SCALE / 20n, maxMult: 2n * SCALE })).toBe((12n * SCALE) / 10n);
    expect(demandMultiplier(10_000n, { baseline: 0n, k: SCALE, maxMult: 2n * SCALE })).toBe(2n * SCALE);
  });

  it("applies demand to the base price", () => {
    const params = { baseline: 10n, k: SCALE / 20n, maxMult: 2n * SCALE };
    expect(price(linear, params, 43_200n, 14n)).toBe(1_320_000n);
  });

  it("decays an EMA to zero over the window and bounds a burst", () => {
    const first = recordAccess(undefined, 1_000);
    expect(first.acc).toBe(SCALE);
    const burst = recordAccess(first, 1_000);
    expect(burst.acc).toBe(SCALE);
    expect(demandOf(burst, 1_000)).toBe(1n);
    expect(demandOf(burst, 1_000 + 1_800)).toBe(0n);
    expect(demandOf(burst, 1_000 + 3_600)).toBe(0n);
  });
});

describe("formatting and validation", () => {
  it("round-trips decimal amounts", () => {
    expect(parseAmount("1.25", 6)).toBe(1_250_000n);
    expect(formatAmount(1_250_000n, 6)).toBe("1.2500");
    expect(formatAmount(0n, 6)).toBe("0.0000");
  });

  it("rejects invalid curve bounds", () => {
    expect(() => validateParams(linear, demandOff)).not.toThrow();
    expect(() => validateParams({ ...linear, floor: 3_000_000n }, demandOff)).toThrow(/floor/);
    expect(() => validateParams({ ...linear, halfLife: 0n }, demandOff)).toThrow(/halfLife/);
    expect(() => validateParams(linear, { ...demandOff, maxMult: SCALE - 1n })).toThrow(/maxMult/);
  });
});
