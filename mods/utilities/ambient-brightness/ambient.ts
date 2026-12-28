/** From the game's picture to the tint of PetPlay's overlays. Pure: no window, no actors. */
import type { OverlayTint } from "@petplay/classes/overlayTint.ts";

export type AmbientConfig = {
  /** Follow the game; off, PetPlay stays at `brightness`. */
  automatic: boolean;
  /** Brightness in a bright world, and the fixed one without `automatic`. */
  brightness: number;
  /** Brightness in a black world: PetPlay stays readable. */
  minimum: number;
  /** Shifts PetPlay between those two against the game, -0.5 (darker) to 0.5; absent, 0. */
  bias?: number;
  /** Also take on some of the game's colour. */
  matchColor: boolean;
  /** How much of it, 0..1. */
  colorAmount: number;
};

export const DEFAULT_CONFIG: AmbientConfig = {
  automatic: true,
  brightness: 1,
  minimum: 0.4,
  matchColor: false,
  colorAmount: 0.4,
};

/** Below this nothing of PetPlay could be read, its settings page included. */
export const LOWEST_BRIGHTNESS = 0.1;

export function sanitizeConfig(raw: unknown): AmbientConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_CONFIG;
  const flag = (value: unknown, or: boolean) => typeof value === "boolean" ? value : or;
  const number = (value: unknown, low: number, or: number, high = 1) =>
    typeof value === "number" && Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : or;
  return {
    automatic: flag(r.automatic, d.automatic),
    brightness: number(r.brightness, LOWEST_BRIGHTNESS, d.brightness),
    minimum: number(r.minimum, LOWEST_BRIGHTNESS, d.minimum),
    bias: number(r.bias, -0.5, 0, 0.5),
    matchColor: flag(r.matchColor, d.matchColor),
    colorAmount: number(r.colorAmount, 0, d.colorAmount),
  };
}

export type Ambient = {
  /** How bright the picture looks, 0..1: its average, pulled up by its bright parts. */
  level: number;
  /** Its average linear colour, scaled so that the largest channel is 1. */
  color: [number, number, number];
};

const toLinear = Float32Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

/** Measures a BGRA sRGB picture. */
export function measure(bgra: Uint8Array): Ambient {
  const count = bgra.length / 4;
  const looks = new Float32Array(count);
  let sum = 0, red = 0, green = 0, blue = 0;
  for (let i = 0; i < count; i++) {
    const b = toLinear[bgra[i * 4]!]!, g = toLinear[bgra[i * 4 + 1]!]!, r = toLinear[bgra[i * 4 + 2]!]!;
    red += r;
    green += g;
    blue += b;
    // Luminance as the eye grades it, not linear light: half as bright should look like half.
    sum += looks[i] = (0.2126 * r + 0.7152 * g + 0.0722 * b) ** (1 / 2.2);
  }
  looks.sort();
  const bright = looks[Math.floor((count - 1) * 0.9)] ?? 0;
  const most = Math.max(red, green, blue);
  return {
    level: count ? 0.6 * sum / count + 0.4 * bright : 0,
    color: most / count > 1e-4 ? [red / most, green / most, blue / most] : [1, 1, 1],
  };
}

/** Game levels that give PetPlay its minimum and its full brightness. */
const DARK = 0.05, BRIGHT = 0.55;
/** Below 1, dim worlds get more than their share: most are dim, few are black. */
const CURVE = 0.8;

/** The tint for a measured game, or for none (`null`: nothing to match). */
export function tintFor(config: AmbientConfig, ambient: Ambient | null): OverlayTint {
  const { brightness, minimum, bias = 0, matchColor, colorAmount } = config;
  if (!config.automatic || !ambient) return [brightness, brightness, brightness];
  const matched = Math.min(1, Math.max(0, (ambient.level - DARK) / (BRIGHT - DARK))) ** CURVE;
  const share = Math.min(1, Math.max(0, matched + bias));
  const low = Math.min(minimum, brightness);
  const level = low + (brightness - low) * share;
  const amount = matchColor ? colorAmount : 0;
  return ambient.color.map((c) => level * (1 - amount + amount * c)) as [number, number, number];
}

/** Time constant of a change either way: it is all but complete after four of these. */
const EASE_MS = 1000;
/** A target this close to the last one is noise in the picture. */
const DEAD_BAND = 0.03;
const SETTLED = 0.002;

/** Eases the shown tint to its target, ignoring small wobbles and rounding off flashes. */
export class TintEasing {
  current: OverlayTint = [1, 1, 1];
  private target: OverlayTint = [1, 1, 1];

  aim(target: OverlayTint, exact = false): void {
    const changed = target.some((c, i) => Math.abs(c - this.target[i]!) > DEAD_BAND);
    if (exact || changed) this.target = target;
  }

  /** Whether the tint changed. */
  step(elapsedMs: number): boolean {
    if (this.current.every((c, i) => c === this.target[i])) return false;
    this.current = this.current.map((c, i) => {
      const to = this.target[i]!;
      const next = c + (to - c) * (1 - Math.exp(-elapsedMs / EASE_MS));
      return Math.abs(to - next) < SETTLED ? to : next;
    }) as [number, number, number];
    return true;
  }
}
