export const USDC_DECIMALS = 6;
export const USDC_UNIT = 10n ** 6n;

/** Format a 6-decimal USDC amount (compatibility with the pre-x402 UI). */
export function formatUsdc(amount: bigint, displayDecimals = 4): string {
  return formatAmount(amount, USDC_DECIMALS, displayDecimals);
}

/** Parse a 6-decimal USDC amount (compatibility with the pre-x402 UI). */
export function parseUsdc(value: string): bigint {
  return parseAmount(value, USDC_DECIMALS);
}

import type { Curve, DemandParams, DemandState } from "./types.ts";

export type { Curve, DemandParams, DemandState };

/**
 * Fixed-point and curve math.
 *
 * This is the TypeScript port of `contracts/src/libraries/PriceCurve.sol` from the
 * old Arc branch, kept integer-exact:
 *
 *   price(age, demand) = decay(age) * demandMultiplier(demand) / 1e18
 *
 * Amounts are atomic units of the settlement asset (6 decimals for USD tokens).
 * Age is seconds. Multipliers are 1e18 fixed point. No floating point.
 */

export const SCALE = 10n ** 18n;
export const BPS_DENOMINATOR = 10_000n;

/** Demand EMA window in seconds (weight decays linearly to zero over this). */
export const DEMAND_WINDOW = 3_600;
/** Minimum spacing for one full unit of access weight (burst damper). */
export const DEMAND_MIN_SPACING = 60;

/** Parameter bounds, mirroring the old DatasetRegistry. */
export const MAX_P0 = 2n ** 128n;
export const MAX_MULT = 2n ** 64n;
export const MAX_HALFLIFE = 2n ** 64n;
export const MAX_K = 10n ** 24n;

export function decayLinear(p0: bigint, floor: bigint, age: bigint, aMax: bigint): bigint {
  if (age >= aMax) return floor;
  if (p0 <= floor) return floor;
  const drop = ((p0 - floor) * age) / aMax;
  const value = p0 - drop;
  return value < floor ? floor : value;
}

export function decayHalving(p0: bigint, floor: bigint, age: bigint, halfLife: bigint): bigint {
  if (halfLife === 0n) return floor;
  if (p0 <= floor) return floor;
  const k = age / halfLife;
  if (k >= 256n) return floor;
  const r = age % halfLife;
  const value = p0 >> k;
  const interpolated = (value * (2n * halfLife - r)) / (2n * halfLife);
  return interpolated < floor ? floor : interpolated;
}

export function decay(curve: Curve, age: bigint): bigint {
  const a = age < 0n ? 0n : age;
  return curve.halving
    ? decayHalving(curve.p0, curve.floor, a, curve.halfLife)
    : decayLinear(curve.p0, curve.floor, a, curve.aMax);
}

export function demandMultiplier(demand: bigint, params: DemandParams): bigint {
  if (demand <= params.baseline) return SCALE;
  const bump = params.k * (demand - params.baseline);
  const mult = SCALE + bump;
  return mult > params.maxMult ? params.maxMult : mult;
}

export function price(curve: Curve, params: DemandParams, age: bigint, demand: bigint): bigint {
  return (decay(curve, age) * demandMultiplier(demand, params)) / SCALE;
}

/** Decay an EMA accumulator linearly to zero over DEMAND_WINDOW. */
export function decayedAccumulator(acc: bigint, elapsed: number): bigint {
  if (elapsed >= DEMAND_WINDOW) return 0n;
  if (elapsed <= 0) return acc;
  return (acc * BigInt(DEMAND_WINDOW - elapsed)) / BigInt(DEMAND_WINDOW);
}

/**
 * Effective access count: the time-decayed EMA, floored to an integer.
 * Mirrors `FreshnessRegister.demandOf`.
 */
export function demandOf(state: DemandState | undefined, nowSec: number): bigint {
  if (!state || state.updatedAt === 0) return 0n;
  if (nowSec < state.updatedAt) return state.acc / SCALE;
  const decayed = decayedAccumulator(state.acc, nowSec - state.updatedAt);
  return decayed / SCALE;
}

/**
 * Record one access at `nowSec`, mirroring `FreshnessRegister.recordAccess`:
 * same-instant bursts add bounded weight (dt / DEMAND_MIN_SPACING), so a single
 * block of wash buys cannot instantly spike demand.
 */
export function recordAccess(state: DemandState | undefined, nowSec: number): DemandState {
  const last = state?.updatedAt ?? 0;
  const acc = state?.acc ?? 0n;
  const dt = last === 0 ? DEMAND_WINDOW : Math.max(0, nowSec - last);
  const decayed = decayedAccumulator(acc, last === 0 ? DEMAND_WINDOW : dt);
  const increment = dt >= DEMAND_MIN_SPACING ? SCALE : (SCALE * BigInt(dt)) / BigInt(DEMAND_MIN_SPACING);
  return { acc: decayed + increment, updatedAt: nowSec };
}

/** Validate curve/demand parameters so pricing can never brick. */
export function validateParams(curve: Curve, demand: DemandParams): void {
  if (curve.halfLife === 0n) throw new Error("halfLife must be positive");
  if (curve.halfLife > MAX_HALFLIFE) throw new Error("halfLife exceeds MAX_HALFLIFE");
  if (!curve.halving && curve.aMax === 0n) throw new Error("aMax must be positive for a linear curve");
  if (curve.floor > curve.p0) throw new Error("floor must not exceed p0");
  if (curve.p0 > MAX_P0) throw new Error("p0 exceeds MAX_P0");
  if (demand.maxMult < SCALE) throw new Error("maxMult must be >= 1e18");
  if (demand.maxMult > MAX_MULT) throw new Error("maxMult exceeds MAX_MULT");
  if (demand.k > MAX_K) throw new Error("k exceeds MAX_K");
}

/** Format atomic units as a decimal string with `decimals` precision. */
export function formatAmount(amount: bigint, decimals: number, displayDecimals = 4): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const unit = 10n ** BigInt(decimals);
  const whole = abs / unit;
  const frac = abs % unit;
  const tail = frac.toString().padStart(decimals, "0").slice(0, displayDecimals);
  return `${negative ? "-" : ""}${whole}${displayDecimals > 0 ? `.${tail}` : ""}`;
}

/** Parse a decimal string into atomic units. Throws on malformed input. */
export function parseAmount(value: string, decimals: number): bigint {
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) throw new Error(`invalid decimal amount: ${value}`);
  const [whole, frac = ""] = trimmed.split(".");
  const padded = (frac + "0".repeat(decimals)).slice(0, decimals);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(padded || "0");
}

/** Convert a USD display amount to atomic units for a USD-pegged asset. */
export function usdToAtomic(usd: string, decimals: number): bigint {
  return parseAmount(usd, decimals);
}
