/**
 * Adaptive 1-Euro pointer smoothing (matching XSOverlay's `PanelPointerFilter` + angular
 * `LimitSteering` clamp), alongside PetPlay's classic exponential smoothing mode.
 *
 * Unlike a fixed-tau EMA, the 1-Euro filter uses a low cutoff (`minCutoffHz`) when the hand is
 * nearly still to damp micro-tremor, and raises the cutoff proportionally to speed (`beta * |v|`)
 * so intentional moves and flicks stay crisp with minimal lag.
 */

export type CursorSmoothingMode = "ema" | "one-euro";

export function isCursorSmoothingMode(value: unknown): value is CursorSmoothingMode {
  return value === "ema" || value === "one-euro";
}

export const ONE_EURO_DERIVATIVE_CUTOFF_HZ = 5.0;
/** Maximum angular deviation (~0.43 deg) between the filtered ray and raw controller ray. */
export const ONE_EURO_MAX_STEERING_TAN = 0.0075;

const LOW_CUTOFF_HZ = 1.0;
const HIGH_SMOOTHING_CUTOFF_HZ = 0.25;
const FIRST_ENABLED_STRENGTH = 0.01;
const LOW_SMOOTHING_BETA = 375.0;
const HIGH_SMOOTHING_BETA = 0.25;

export function oneEuroAlpha(cutoffHz: number, dtSeconds: number): number {
  const te = 2 * Math.PI * cutoffHz * dtSeconds;
  return te / (1 + te);
}

export function oneEuroParams(strength: number): { minCutoffHz: number; beta: number } {
  const clamped = Math.max(0, Math.min(1, strength));
  const amount = Math.max(
    0,
    Math.min(1, (clamped - FIRST_ENABLED_STRENGTH) / (1 - FIRST_ENABLED_STRENGTH)),
  );
  return {
    minCutoffHz: LOW_CUTOFF_HZ + (HIGH_SMOOTHING_CUTOFF_HZ - LOW_CUTOFF_HZ) * amount,
    beta: LOW_SMOOTHING_BETA + (HIGH_SMOOTHING_BETA - LOW_SMOOTHING_BETA) * amount,
  };
}

export function stepOneEuroAxis(
  raw: number,
  pos: number,
  vel: number,
  minCutoffHz: number,
  beta: number,
  dAlpha: number,
  dtSeconds: number,
): { pos: number; vel: number } {
  const diff = raw - pos;
  const nextVel = vel + dAlpha * (diff / dtSeconds - vel);
  const cutoff = minCutoffHz + beta * Math.abs(nextVel);
  const nextPos = pos + oneEuroAlpha(cutoff, dtSeconds) * diff;
  return { pos: nextPos, vel: nextVel };
}
