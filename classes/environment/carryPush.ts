/**
 * Push/pull of a carried window, replayed identically by every presenter.
 *
 * The worker moves a carried window along the grabbing ray by shifting its latched offset each
 * frame (`shiftCarryOffsetAlongRay`). A window and what hangs from it (a keyboard, toolbars) can be
 * drawn by different processes: the display overlay host draws a desktop screen, the decoupled
 * renderer the keyboard. Each used to smooth the shifting offset on its own frames, from messages
 * that reach it at different times, so the two drifted apart by centimetres while pushing and
 * snapped back together when the stick stopped.
 *
 * Instead the worker stamps every shift with wall-clock time and the cumulative offset (in the
 * pointer's frame) the item's local matrix was captured at. Presenters keep those samples per carry
 * and place items at the offset the timeline had at `PUSH_PLAYBACK_DELAY_MS` before the vsync they
 * present for. Interpolating a shared, timestamped history gives the same answer in every process
 * however late each message arrives, as long as it arrives within the delay.
 */
import * as THREE from "three";

/**
 * How presenters replay the push timeline: `delayMs` behind the vsync they present for (it covers
 * IPC and wake-ups; a sample that arrives within it is replayed exactly), extrapolating the last
 * segment for up to `extrapolateMs` past the newest sample they have. Mutable for the
 * `carryrigid` playtest, which sweeps it.
 */
export const carryPushTiming = { delayMs: 40, extrapolateMs: 25 };

/** Wall-clock milliseconds, comparable across processes on this machine. */
export function epochNowMs(): number {
  return performance.timeOrigin + performance.now();
}

type Vec3 = readonly [number, number, number];

/**
 * A carry's push state when an item's local matrix was captured: the cumulative shift along the
 * ray since the grab (`offset`, pointer frame, metres) at `at` (epoch ms), and the sample before it,
 * so a presenter that missed packets still interpolates the segment that led here.
 */
export type CarryPush = {
  at: number;
  offset: Vec3;
  prevAt: number;
  prevOffset: Vec3;
};

/** Keeps push samples this long behind the newest one. */
const HISTORY_MS = 1000;

/** One carry's push timeline, as far as this presenter has received it. */
export class PushTrack {
  private samples: { at: number; offset: Vec3 }[] = [];

  add(push: CarryPush | undefined): void {
    if (!push) return;
    this.insert(push.prevAt, push.prevOffset);
    this.insert(push.at, push.offset);
  }

  clear(): void {
    this.samples = [];
  }

  get empty(): boolean {
    return this.samples.length === 0;
  }

  /**
   * The cumulative offset at `atMs`: interpolated between samples, held before the first, and
   * past the newest extrapolated along the last segment for at most `extrapolateMs`.
   */
  offsetAt(atMs: number, out: THREE.Vector3, extrapolateMs = 0): THREE.Vector3 {
    const s = this.samples;
    if (s.length === 0) return out.set(0, 0, 0);
    if (atMs <= s[0].at) return out.fromArray(s[0].offset);
    const last = s[s.length - 1];
    if (atMs >= last.at) {
      out.fromArray(last.offset);
      const before = s[s.length - 2];
      const span = before ? last.at - before.at : 0;
      if (extrapolateMs > 0 && span > 0) {
        const f = Math.min(atMs - last.at, extrapolateMs) / span;
        out.x += (last.offset[0] - before.offset[0]) * f;
        out.y += (last.offset[1] - before.offset[1]) * f;
        out.z += (last.offset[2] - before.offset[2]) * f;
      }
      return out;
    }
    let i = s.length - 1;
    while (i > 0 && s[i - 1].at > atMs) i--;
    const a = s[i - 1], b = s[i];
    const span = b.at - a.at;
    const f = span > 0 ? (atMs - a.at) / span : 1;
    return out.set(
      a.offset[0] + (b.offset[0] - a.offset[0]) * f,
      a.offset[1] + (b.offset[1] - a.offset[1]) * f,
      a.offset[2] + (b.offset[2] - a.offset[2]) * f,
    );
  }

  private insert(at: number, offset: Vec3): void {
    if (!Number.isFinite(at)) return;
    const s = this.samples;
    let i = s.length;
    while (i > 0 && s[i - 1].at > at) i--;
    // The same instant again (each packet repeats its previous sample): keep the newest value.
    if (i > 0 && s[i - 1].at === at) {
      s[i - 1] = { at, offset };
    } else {
      s.splice(i, 0, { at, offset });
    }
    const newest = s[s.length - 1].at;
    let drop = 0;
    while (drop < s.length - 2 && s[drop + 1].at < newest - HISTORY_MS) drop++;
    if (drop > 0) s.splice(0, drop);
  }
}

const shift = new THREE.Matrix4();
const localScratch = new THREE.Matrix4();

/**
 * `local` (captured at push offset `from`) moved to push offset `to`: the difference is a
 * translation in the pointer's frame, so it multiplies from the left.
 */
export function pushedLocal(
  local: ArrayLike<number>,
  from: Vec3,
  to: THREE.Vector3 | Vec3,
  out: THREE.Matrix4,
): THREE.Matrix4 {
  const tx = (Array.isArray(to) ? to[0] : (to as THREE.Vector3).x) - from[0];
  const ty = (Array.isArray(to) ? to[1] : (to as THREE.Vector3).y) - from[1];
  const tz = (Array.isArray(to) ? to[2] : (to as THREE.Vector3).z) - from[2];
  localScratch.fromArray(local as number[]);
  return out.copy(shift.makeTranslation(tx, ty, tz)).multiply(localScratch);
}

/** Next vsync in epoch ms from a pacer's phase sample, or `null` without a usable phase. */
export function nextVsyncEpochMs(
  phase: { msSinceVsync: number } | null | undefined,
  periodMs: number,
): number | null {
  if (!phase || !Number.isFinite(phase.msSinceVsync) || !(periodMs > 0)) return null;
  const since = ((phase.msSinceVsync % periodMs) + periodMs) % periodMs;
  return epochNowMs() - since + periodMs;
}
