/**
 * Smooth presentation of a display pose that arrives as irregular network updates.
 *
 * Replicas (and an owner watching a remote holder) receive accepted poses whenever the holder's
 * updates reach the owner, typically 30-90 Hz with network jitter. Drawing each one as it arrives
 * steps visibly. Instead the view plays the received poses back a little behind real time and
 * interpolates between them: linear position and scale, slerped orientation. The delay adapts to
 * the measured arrival interval and jitter. When updates stop the view settles on the last pose; it
 * never extrapolates past it.
 *
 * Times are this machine's (`performance.now()` at receipt), so no clock is shared with the sender.
 */
import type { DisplayPose } from "./displayDelegate.ts";

/** Bounds of the playback delay (ms). */
export const MIN_SMOOTHING_DELAY_MS = 30;
export const MAX_SMOOTHING_DELAY_MS = 200;
/** Arrivals further apart than this start a new burst (the holder paused): don't learn from them. */
const BURST_GAP_MS = 250;
const MAX_SAMPLES = 64;

type Sample = { t: number; pose: DisplayPose };

export class PoseSmoother {
  private samples: Sample[] = [];
  /** Smoothed arrival interval and its mean deviation (ms). */
  private interval = 1000 / 60;
  private jitter = 4;

  /** The playback delay now in use (ms). */
  delayMs(): number {
    return Math.min(
      MAX_SMOOTHING_DELAY_MS,
      Math.max(MIN_SMOOTHING_DELAY_MS, this.interval * 1.5 + this.jitter * 3),
    );
  }

  /**
   * Add an accepted pose received at `t`. `snap` drops the history so the next sample shows this
   * pose at once (first pose, or the local holder whose own motion is already immediate).
   */
  push(pose: DisplayPose, t: number, snap = false): void {
    const last = this.samples.at(-1);
    if (snap || !last) {
      this.samples = [{ t, pose: clonePose(pose) }];
      return;
    }
    if (samePose(last.pose, pose)) return;
    const gap = t - last.t;
    if (gap > 0 && gap < BURST_GAP_MS) {
      const deviation = Math.abs(gap - this.interval);
      this.interval += (gap - this.interval) * 0.1;
      this.jitter += (deviation - this.jitter) * 0.1;
    } else if (gap >= BURST_GAP_MS) {
      // After a pause, start the motion from the resting pose at the moment the update arrived,
      // rather than interpolating across the whole pause.
      this.samples.push({ t: Math.max(last.t, t - this.interval), pose: clonePose(last.pose) });
    }
    this.samples.push({ t: Math.max(t, last.t), pose: clonePose(pose) });
    if (this.samples.length > MAX_SAMPLES) this.samples.splice(0, this.samples.length - MAX_SAMPLES);
  }

  /** The pose to draw at `now`, or null before any pose arrived. */
  sample(now: number): DisplayPose | null {
    const samples = this.samples;
    if (samples.length === 0) return null;
    const t = now - this.delayMs();
    // Drop samples the playhead has passed, keeping the one before it to interpolate from.
    let start = 0;
    while (start + 1 < samples.length && samples[start + 1].t <= t) start++;
    if (start > 0) samples.splice(0, start);
    const a = samples[0];
    const b = samples[1];
    if (!b || t <= a.t) return clonePose(a.pose);
    const u = Math.min(1, (t - a.t) / Math.max(1e-6, b.t - a.t));
    return lerpPose(a.pose, b.pose, u);
  }
}

function clonePose(pose: DisplayPose): DisplayPose {
  return {
    position: [...pose.position],
    orientation: [...pose.orientation],
    scale: [...pose.scale],
  };
}

function samePose(a: DisplayPose, b: DisplayPose): boolean {
  for (let i = 0; i < 3; i++) {
    if (a.position[i] !== b.position[i] || a.scale[i] !== b.scale[i]) return false;
  }
  for (let i = 0; i < 4; i++) if (a.orientation[i] !== b.orientation[i]) return false;
  return true;
}

const lerp = (a: number, b: number, u: number) => a + (b - a) * u;

export function lerpPose(a: DisplayPose, b: DisplayPose, u: number): DisplayPose {
  return {
    position: [0, 1, 2].map((i) => lerp(a.position[i], b.position[i], u)) as DisplayPose["position"],
    orientation: slerp(a.orientation, b.orientation, u),
    scale: [0, 1, 2].map((i) => lerp(a.scale[i], b.scale[i], u)) as DisplayPose["scale"],
  };
}

function slerp(
  a: DisplayPose["orientation"],
  b: DisplayPose["orientation"],
  u: number,
): DisplayPose["orientation"] {
  let [bx, by, bz, bw] = b;
  let cos = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  // Take the short way round.
  if (cos < 0) {
    cos = -cos;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  let wa: number, wb: number;
  if (cos > 0.9995) {
    wa = 1 - u;
    wb = u;
  } else {
    const angle = Math.acos(cos);
    const sin = Math.sin(angle);
    wa = Math.sin((1 - u) * angle) / sin;
    wb = Math.sin(u * angle) / sin;
  }
  const q = [
    a[0] * wa + bx * wb,
    a[1] * wa + by * wb,
    a[2] * wa + bz * wb,
    a[3] * wa + bw * wb,
  ];
  const length = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / length, q[1] / length, q[2] / length, q[3] / length];
}
