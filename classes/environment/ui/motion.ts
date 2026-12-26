/**
 * Shared spring & color motion primitives for PetPlay's spatial UI.
 *
 * Built on `math/time` (zero-allocation analytical springs), `math/color` (linear-light color
 * interpolation), `@pmndrs/scheduler` (one lazy per-root frame job while anything is moving),
 * and `@preact/signals-core` (reactive props consumed directly by `@pmndrs/uikit` with zero
 * React re-renders).
 *
 * When every spring is at rest the scheduler job unregisters itself, so idle cost is zero.
 */
import { useEffect, useRef } from "react";
import { type ReadonlySignal, type Signal, signal } from "@preact/signals-core";
import { getScheduler, useStore } from "@react-three/fiber/webgpu";
import { spring, type Spring } from "math/time";
import { color, type Color } from "math/color";

export type SpringConfig = {
  /** Approximate settling time in seconds (see `spring.fromResponse`). */
  readonly smoothTime: number;
  /** `1` = critically damped (no overshoot), `< 1` = bouncy, `> 1` = sluggish. */
  readonly dampingRatio: number;
  /** Snap-to-target threshold for both displacement and velocity. */
  readonly epsilon?: number;
};

/** Fast, crisp hover/focus/color response with barely perceptible settle. */
export const SPRING_SNAPPY: SpringConfig = {
  smoothTime: spring.fromResponse(0.14),
  dampingRatio: 0.92,
  epsilon: 1e-4,
};

/** Playful slight overshoot for toast/panel entrances and release pops. */
export const SPRING_BOUNCY: SpringConfig = {
  smoothTime: spring.fromResponse(0.22),
  dampingRatio: 0.68,
  epsilon: 1e-4,
};

/** Critically damped (zero overshoot) for opacity, fades, and slides. */
export const SPRING_SMOOTH: SpringConfig = {
  smoothTime: spring.fromResponse(0.24),
  dampingRatio: 1.0,
  epsilon: 1e-4,
};

/** Punchy tactile micro-bounce for button/keycap press & release. */
export const SPRING_TACTILE: SpringConfig = {
  smoothTime: spring.fromResponse(0.11),
  dampingRatio: 0.76,
  epsilon: 1e-4,
};

/**
 * Garry's Mod's notices: thrown at their place, well past it, and back. This is that game's
 * per-frame formula (pull 15, friction 0.95 - 8 dt, at 60 fps) as a spring.
 */
export const SPRING_GMOD: SpringConfig = {
  smoothTime: spring.fromResponse(0.44),
  dampingRatio: 0.425,
  epsilon: 1e-4,
};

const MAX_STEP_DELTA_S = 0.05;
const DEFAULT_EPSILON = 1e-4;

// ---------------------------------------------------------------------------
// Linear-light hex color blending (`math/color`)
// ---------------------------------------------------------------------------

const parsedHexCache = new Map<string, Color | null>();
const _blendColor: Color = color.create();

function parseHexCached(hex: string): Color | null {
  const existing = parsedHexCache.get(hex);
  if (existing !== undefined) return existing;
  const parsed = color.fromColorInput(hex);
  parsedHexCache.set(hex, parsed);
  return parsed;
}

/**
 * Blend two `#rrggbb` hex colors in linear light (`math/color`) so mid-transition tones stay
 * vivid instead of muddying through dark gamma midpoints.
 */
export function mixHexColor(from: string, to: string, t: number): string {
  if (t <= 0 || from === to) return from;
  if (t >= 1) return to;
  const a = parseHexCached(from);
  const b = parseHexCached(to);
  if (a == null || b == null) return t >= 0.5 ? to : from;
  color.lerp(_blendColor, a, b, t);
  return `#${color.toHexString(_blendColor)}`;
}

// ---------------------------------------------------------------------------
// Spring entries & lazy scheduler driver
// ---------------------------------------------------------------------------

export interface ScalarSpringEntry {
  readonly state: Spring<number>;
  target: number;
  config: SpringConfig;
  readonly onUpdate: (value: number) => void;
}

/**
 * Steps a set of active scalar springs and automatically drops settled entries.
 * Exported directly so unit tests and non-R3F loops can drive springs deterministically.
 */
export class SpringDriver {
  private readonly active: ScalarSpringEntry[] = [];
  private unsubscribe: (() => void) | null = null;
  private readonly onWake?: (step: (delta: number) => void) => () => void;

  constructor(onWake?: (step: (delta: number) => void) => () => void) {
    this.onWake = onWake;
  }

  get activeCount(): number {
    return this.active.length;
  }

  /** Ensure `entry` is stepped on upcoming frames until it settles at `entry.target`. */
  activate(entry: ScalarSpringEntry): void {
    const eps = entry.config.epsilon ?? DEFAULT_EPSILON;
    if (
      Math.abs(entry.state.value - entry.target) <= eps &&
      Math.abs(entry.state.velocity) <= eps
    ) {
      entry.state.value = entry.target;
      entry.state.velocity = 0;
      entry.onUpdate(entry.target);
      this.deactivate(entry);
      return;
    }
    if (this.active.indexOf(entry) === -1) {
      this.active.push(entry);
    }
    if (this.unsubscribe == null && this.onWake != null) {
      this.unsubscribe = this.onWake((delta) => this.step(delta));
    }
  }

  deactivate(entry: ScalarSpringEntry): void {
    const idx = this.active.indexOf(entry);
    if (idx !== -1) {
      const last = this.active.length - 1;
      if (idx !== last) this.active[idx] = this.active[last];
      this.active.pop();
    }
    if (this.active.length === 0 && this.unsubscribe != null) {
      const unsub = this.unsubscribe;
      this.unsubscribe = null;
      unsub();
    }
  }

  /** Advance all active springs by `delta` seconds (clamped to avoid frame-stall explosions). */
  step(delta: number): void {
    const list = this.active;
    if (list.length === 0) return;
    const dt = Number.isFinite(delta) && delta > 0 ? Math.min(delta, MAX_STEP_DELTA_S) : 0;
    if (dt === 0) return;

    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i];
      const { state, target, config } = entry;
      spring.update(state, target, config.smoothTime, config.dampingRatio, dt);
      const eps = config.epsilon ?? DEFAULT_EPSILON;
      if (
        Math.abs(state.value - target) <= eps &&
        Math.abs(state.velocity) <= eps
      ) {
        state.value = target;
        state.velocity = 0;
        const last = list.length - 1;
        if (i !== last) list[i] = list[last];
        list.pop();
        entry.onUpdate(target);
      } else {
        entry.onUpdate(state.value);
      }
    }

    if (list.length === 0 && this.unsubscribe != null) {
      const unsub = this.unsubscribe;
      this.unsubscribe = null;
      unsub();
    }
  }

  dispose(): void {
    this.active.length = 0;
    if (this.unsubscribe != null) {
      const unsub = this.unsubscribe;
      this.unsubscribe = null;
      unsub();
    }
  }
}

const rootDrivers = new Map<string, SpringDriver>();

/** Total number of currently active UI springs across all R3F roots (zero when idle). */
export function getActiveSpringCount(): number {
  let total = 0;
  for (const driver of rootDrivers.values()) total += driver.activeCount;
  return total;
}

/**
 * Returns the shared lazy `SpringDriver` bound to a given R3F scheduler `rootId`.
 * Registers one `phase: "update"` job on `@pmndrs/scheduler` only while at least one spring is moving.
 */
export function getRootSpringDriver(rootId: string | undefined): SpringDriver {
  const key = rootId ?? "__default__";
  let driver = rootDrivers.get(key);
  if (driver != null) return driver;
  driver = new SpringDriver((stepFn) =>
    getScheduler().register(
      (_state, delta) => stepFn(delta),
      {
        id: `petplay-ui-springs-${key}`,
        phase: "update",
        rootId,
      },
    )
  );
  rootDrivers.set(key, driver);
  return driver;
}

// ---------------------------------------------------------------------------
// React hooks (zero React re-renders during animation)
// ---------------------------------------------------------------------------

export interface SpringSignalHandle {
  /** Reactive signal suitable for `@pmndrs/uikit` props (zero re-renders on update). */
  readonly value: ReadonlySignal<number>;
  /** Add an instantaneous velocity kick (e.g. negative impulse for a tactile click dip). */
  impulse(velocity: number): void;
  /** Snap immediately to `next` with zero velocity. */
  jump(next: number): void;
}

/**
 * Drive a `@preact/signals-core` numeric signal toward `target` using an analytical `math/time`
 * spring on the enclosing R3F root's `@pmndrs/scheduler`.
 */
export function useSpringSignal(
  target: number,
  config: SpringConfig = SPRING_SNAPPY,
  initialValue: number = target,
): SpringSignalHandle {
  const store = useStore();
  const sigRef = useRef<Signal<number> | null>(null);
  if (sigRef.current == null) sigRef.current = signal(initialValue);
  const sig = sigRef.current;

  const entryRef = useRef<ScalarSpringEntry | null>(null);
  if (entryRef.current == null) {
    entryRef.current = {
      state: spring.create(initialValue),
      target,
      config,
      onUpdate: (v) => {
        sig.value = v;
      },
    };
  }
  const entry = entryRef.current;
  entry.config = config;

  const rootId = store.getState().internal.rootId;
  const driver = getRootSpringDriver(rootId);

  useEffect(() => {
    entry.target = target;
    driver.activate(entry);
  }, [driver, entry, target]);

  useEffect(() => () => driver.deactivate(entry), [driver, entry]);

  const handleRef = useRef<SpringSignalHandle | null>(null);
  if (handleRef.current == null) {
    handleRef.current = {
      value: sig,
      impulse(velocity: number) {
        entry.state.velocity += velocity;
        driver.activate(entry);
      },
      jump(next: number) {
        entry.state.value = next;
        entry.state.velocity = 0;
        entry.target = next;
        sig.value = next;
        driver.deactivate(entry);
      },
    };
  }
  return handleRef.current;
}

/**
 * Smoothly blend a `#rrggbb` hex color in linear light (`math/color`) whenever `targetHex` changes,
 * returning a `ReadonlySignal<string>` consumed directly by `@pmndrs/uikit`.
 */
export function useSpringColor(
  targetHex: string,
  config: SpringConfig = SPRING_SNAPPY,
): ReadonlySignal<string> {
  const store = useStore();
  const sigRef = useRef<Signal<string> | null>(null);
  if (sigRef.current == null) sigRef.current = signal(targetHex);
  const sig = sigRef.current;

  const endpointsRef = useRef({ from: targetHex, to: targetHex });
  const entryRef = useRef<ScalarSpringEntry | null>(null);
  if (entryRef.current == null) {
    entryRef.current = {
      state: spring.create(1),
      target: 1,
      config,
      onUpdate: (t) => {
        const clamped = Math.max(0, Math.min(1, t));
        sig.value = mixHexColor(endpointsRef.current.from, endpointsRef.current.to, clamped);
      },
    };
  }
  const entry = entryRef.current;
  entry.config = config;

  const rootId = store.getState().internal.rootId;
  const driver = getRootSpringDriver(rootId);

  useEffect(() => {
    if (endpointsRef.current.to === targetHex) return;
    // Start the next blend from whatever color is currently on screen so rapid hover/unhover
    // never jumps back to an old endpoint.
    endpointsRef.current = { from: sig.value, to: targetHex };
    entry.state.value = 0;
    entry.state.velocity = 0;
    entry.target = 1;
    driver.activate(entry);
  }, [driver, entry, sig, targetHex]);

  useEffect(() => () => driver.deactivate(entry), [driver, entry]);

  return sig;
}
