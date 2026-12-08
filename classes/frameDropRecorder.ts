/**
 * Lightweight, always-on dropped-frame flight recorder.
 *
 * Designed for zero heap allocations on healthy frames:
 * - Pre-allocates a fixed ring buffer of `capacity` slots and mutates slots in place.
 * - Only queries memory / scene context when a frame actually breaches its budget.
 * - Computes rolling drops-per-minute (`dropsLast60s`), worst spikes, and likely root cause
 *   (`gc-likely`, `slow-r3f-update`, `event-loop-or-commit-stall`, `budget-overrun`).
 */

export type FrameDropCause =
  | "gc-likely"
  | "slow-r3f-update"
  | "event-loop-or-commit-stall"
  | "budget-overrun";

export type FrameDropContext = {
  windowLayerVisible?: boolean;
  toolEditMode?: boolean;
  settingsOpen?: boolean;
  grabbing?: boolean;
  activeSprings?: number;
};

export type FrameDropEvent = {
  seq: number;
  frame: number;
  atMs: number;
  intervalMs: number;
  r3fMs: number;
  gapMs: number;
  budgetMs: number;
  heapUsedMb: number | null;
  heapDeltaKb: number | null;
  cause: FrameDropCause;
  context: FrameDropContext | null;
};

export type FrameDropSummary = {
  totalFrames: number;
  dropsTotal: number;
  dropsLast60s: number;
  worstIntervalMs: number;
  worstR3fMs: number;
  budgetMs: number;
  byCause: Record<FrameDropCause, number>;
  recent: FrameDropEvent[];
};

const DEFAULT_CAPACITY = 64;
const WINDOW_MS = 60_000;
/** Minimum interval multiplier over nominal frame period to count as a dropped frame. */
const DROP_MULTIPLIER = 1.5;
/** Minimum r3f `advance()` duration (ms) to record as a slow-update drop even if interval held. */
const SLOW_R3F_FLOOR_MS = 6.0;
/** Heap drop (bytes) across a stalled frame that strongly indicates a V8 GC pause. */
const GC_DROP_BYTES = 1_500_000;

function readHeapUsedBytes(): number | null {
  try {
    const deno = (globalThis as { Deno?: { memoryUsage?: () => { heapUsed: number } } }).Deno;
    if (typeof deno?.memoryUsage === "function") {
      return deno.memoryUsage().heapUsed;
    }
  } catch {
    // Ignore in environments without Deno.memoryUsage.
  }
  return null;
}

function classifyDrop(
  intervalMs: number,
  r3fMs: number,
  budgetMs: number,
  heapDeltaBytes: number | null,
): FrameDropCause {
  if (heapDeltaBytes != null && heapDeltaBytes <= -GC_DROP_BYTES) {
    return "gc-likely";
  }
  if (r3fMs >= Math.max(SLOW_R3F_FLOOR_MS, budgetMs * 0.5)) {
    return "slow-r3f-update";
  }
  const gapMs = Math.max(0, intervalMs - r3fMs);
  if (gapMs >= budgetMs * 1.25) {
    return "event-loop-or-commit-stall";
  }
  return "budget-overrun";
}

export class FrameDropRecorder {
  private readonly capacity: number;
  private readonly ring: FrameDropEvent[];
  private writeIndex = 0;
  private count = 0;
  private totalFrames = 0;
  private dropsTotal = 0;
  private worstIntervalMs = 0;
  private worstR3fMs = 0;
  private lastBudgetMs = 1000 / 90;
  private lastHeapBytes: number | null = null;
  private lastHeapSampleMs = 0;
  private readonly byCause: Record<FrameDropCause, number> = {
    "gc-likely": 0,
    "slow-r3f-update": 0,
    "event-loop-or-commit-stall": 0,
    "budget-overrun": 0,
  };
  private readonly readContext?: () => FrameDropContext;
  private readonly readHeap: () => number | null;

  constructor(options?: {
    capacity?: number;
    readContext?: () => FrameDropContext;
    readHeap?: () => number | null;
  }) {
    this.capacity = Math.max(4, options?.capacity ?? DEFAULT_CAPACITY);
    this.readContext = options?.readContext;
    this.readHeap = options?.readHeap ?? readHeapUsedBytes;
    this.ring = new Array<FrameDropEvent>(this.capacity);
    for (let i = 0; i < this.capacity; i++) {
      this.ring[i] = {
        seq: 0,
        frame: 0,
        atMs: 0,
        intervalMs: 0,
        r3fMs: 0,
        gapMs: 0,
        budgetMs: 0,
        heapUsedMb: null,
        heapDeltaKb: null,
        cause: "budget-overrun",
        context: null,
      };
    }
  }

  /**
   * Record one XR frame. Zero heap allocations on healthy frames.
   * Returns `true` if the frame was flagged as a drop.
   */
  recordFrame(
    frame: number,
    intervalMs: number,
    r3fMs: number,
    budgetMs: number,
    nowMs = Date.now(),
  ): boolean {
    this.totalFrames++;
    if (Number.isFinite(budgetMs) && budgetMs > 0) {
      this.lastBudgetMs = budgetMs;
    }
    const effectiveBudget = this.lastBudgetMs;

    // Sample heap baseline once per second (~0 cost) so a GC pause during a dropped frame
    // shows up as a clear negative `heapDeltaKb`.
    if (nowMs - this.lastHeapSampleMs >= 1000) {
      this.lastHeapBytes = this.readHeap();
      this.lastHeapSampleMs = nowMs;
    }

    const intervalExceeded = intervalMs > Math.max(effectiveBudget * DROP_MULTIPLIER, effectiveBudget + 4);
    const r3fExceeded = r3fMs > Math.max(SLOW_R3F_FLOOR_MS, effectiveBudget * 0.65);
    if (!intervalExceeded && !r3fExceeded) {
      return false;
    }

    this.dropsTotal++;
    if (intervalMs > this.worstIntervalMs) this.worstIntervalMs = intervalMs;
    if (r3fMs > this.worstR3fMs) this.worstR3fMs = r3fMs;

    const heapNow = this.readHeap();
    const heapDeltaBytes = heapNow != null && this.lastHeapBytes != null
      ? heapNow - this.lastHeapBytes
      : null;
    if (heapNow != null) {
      this.lastHeapBytes = heapNow;
      this.lastHeapSampleMs = nowMs;
    }

    const cause = classifyDrop(intervalMs, r3fMs, effectiveBudget, heapDeltaBytes);
    this.byCause[cause]++;

    const slot = this.ring[this.writeIndex];
    slot.seq = this.dropsTotal;
    slot.frame = frame;
    slot.atMs = nowMs;
    slot.intervalMs = Math.round(intervalMs * 100) / 100;
    slot.r3fMs = Math.round(r3fMs * 100) / 100;
    slot.gapMs = Math.round(Math.max(0, intervalMs - r3fMs) * 100) / 100;
    slot.budgetMs = Math.round(effectiveBudget * 100) / 100;
    slot.heapUsedMb = heapNow != null ? Math.round((heapNow / (1024 * 1024)) * 10) / 10 : null;
    slot.heapDeltaKb = heapDeltaBytes != null ? Math.round(heapDeltaBytes / 1024) : null;
    slot.cause = cause;
    slot.context = this.readContext ? this.readContext() : null;

    this.writeIndex = (this.writeIndex + 1) % this.capacity;
    if (this.count < this.capacity) this.count++;
    return true;
  }

  /** Snapshot summary + newest-first recent drop events. */
  summary(limit = 16, nowMs = Date.now()): FrameDropSummary {
    const cutoff = nowMs - WINDOW_MS;
    let dropsLast60s = 0;
    const recent: FrameDropEvent[] = [];
    const maxRecent = Math.max(0, Math.min(limit, this.count));

    for (let i = 0; i < this.count; i++) {
      const idx = (this.writeIndex - 1 - i + this.capacity) % this.capacity;
      const ev = this.ring[idx];
      if (ev.atMs >= cutoff) dropsLast60s++;
      if (recent.length < maxRecent) {
        recent.push({
          ...ev,
          context: ev.context ? { ...ev.context } : null,
        });
      }
    }

    return {
      totalFrames: this.totalFrames,
      dropsTotal: this.dropsTotal,
      dropsLast60s,
      worstIntervalMs: Math.round(this.worstIntervalMs * 100) / 100,
      worstR3fMs: Math.round(this.worstR3fMs * 100) / 100,
      budgetMs: Math.round(this.lastBudgetMs * 100) / 100,
      byCause: { ...this.byCause },
      recent,
    };
  }

  reset(): void {
    this.writeIndex = 0;
    this.count = 0;
    this.totalFrames = 0;
    this.dropsTotal = 0;
    this.worstIntervalMs = 0;
    this.worstR3fMs = 0;
    this.byCause["gc-likely"] = 0;
    this.byCause["slow-r3f-update"] = 0;
    this.byCause["event-loop-or-commit-stall"] = 0;
    this.byCause["budget-overrun"] = 0;
  }
}
