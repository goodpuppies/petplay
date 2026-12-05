/**
 * Temporal WebXR `XRHand` gesture recognizer.
 *
 * Operates purely on the 25 WebXR `XRHandJoint` world matrices (`Float32Array(25 * 16)`),
 * with no SteamVR-specific dependency. Maintains a fixed-size circular history buffer
 * (zero per-frame allocations) so gestures can be recognized from motion, snap velocity,
 * prior open state, and dwell — not just static pose thresholds.
 */

import { WEBXR_HAND_JOINT_COUNT } from "./openVrHandSkeleton.ts";

/** Joint indices in canonical WebXR `XRHandJoint` order. */
export const JOINT = {
  WRIST: 0,
  THUMB_METACARPAL: 1,
  THUMB_PROXIMAL: 2,
  THUMB_DISTAL: 3,
  THUMB_TIP: 4,
  INDEX_METACARPAL: 5,
  INDEX_PROXIMAL: 6,
  INDEX_INTERMEDIATE: 7,
  INDEX_DISTAL: 8,
  INDEX_TIP: 9,
  MIDDLE_METACARPAL: 10,
  MIDDLE_PROXIMAL: 11,
  MIDDLE_INTERMEDIATE: 12,
  MIDDLE_DISTAL: 13,
  MIDDLE_TIP: 14,
  RING_METACARPAL: 15,
  RING_PROXIMAL: 16,
  RING_INTERMEDIATE: 17,
  RING_DISTAL: 18,
  RING_TIP: 19,
  PINKY_METACARPAL: 20,
  PINKY_PROXIMAL: 21,
  PINKY_INTERMEDIATE: 22,
  PINKY_DISTAL: 23,
  PINKY_TIP: 24,
} as const;

export type HandSide = "left" | "right";

/** Per-frame kinematic features extracted from the 25 WebXR joints. */
export type HandFrameFeatures = {
  timestampMs: number;
  /** Anatomical scale: distance from wrist to middle-finger-metacarpal (metres). */
  handScale: number;
  /** Finger curl in `[0, 1]` (0 = straight/open, 1 = fully curled). */
  thumbCurl: number;
  indexCurl: number;
  middleCurl: number;
  ringCurl: number;
  pinkyCurl: number;
  /** Combined curl of middle + ring + pinky `[0, 1]` (drives `snapGrab`). */
  graspCurl: number;
  /** Tip-to-thumb-tip distances normalized by `handScale`. */
  indexPinchNorm: number;
  middlePinchNorm: number;
  ringPinchNorm: number;
  pinkyPinchNorm: number;
  /** Wrist world position (metres). */
  wristX: number;
  wristY: number;
  wristZ: number;
  /** Wrist linear speed (m/s) estimated over recent frames. */
  wristSpeed: number;
  /** Palm normal pointing out of the palm (unit vector, world space). */
  palmNormalX: number;
  palmNormalY: number;
  palmNormalZ: number;
  /** Dot product of palm normal with vector toward head (`[-1, 1]`, 0 if no head pos). */
  palmFacingHead: number;
};

export type GestureState = {
  /** Whether the gesture is currently engaged. */
  active: boolean;
  /** Continuous normalized progress / strength `[0, 1]`. */
  strength: number;
  /** True on the single frame the gesture transitioned `false -> true`. */
  justStarted: boolean;
  /** True on the single frame the gesture transitioned `true -> false`. */
  justEnded: boolean;
  /** Milliseconds the gesture has been continuously active (0 when inactive). */
  holdMs: number;
};

export type SnapGrabSignals = {
  /** How firmly closed middle+ring+pinky are now `[0, 1]`. */
  close: number;
  /** How open the hand was before the snap impulse `[0, 1]`. */
  priorOpen: number;
  /** Closing impulse velocity evidence `[0, 1]`. */
  velocity: number;
  /** 3-finger synchrony & pose coherence (pre-spread, post-spread, per-finger delta, ratio) `[0, 1]`. */
  synchrony: number;
  /** Hand spatial stabilization evidence (low wrist speed before/at snap) `[0, 1]`. */
  handStability: number;
  /** Closed-pose settle stability evidence `[0, 1]`. */
  settle: number;
  /** Bimanual grab support from the opposite hand (peer active or also snapping) `[0, 1]`. */
  bimanual: number;
  /** Physical proximity to a grabbable surface/edge `[0, 1]` (`0` = far/air, `1` = touching). */
  proximity: number;
  /** Combined overall grab confidence `[0, 1]`. */
  confidence: number;
};

export type HandGestureSnapshot = {
  side: HandSide;
  valid: boolean;
  features: HandFrameFeatures;
  /** Middle + ring + pinky snapping closed. */
  snapGrab: GestureState;
  /** Continuous sub-scores and combined confidence driving `snapGrab`. */
  snapGrabSignals: SnapGrabSignals;
  /** Index + thumb pinch. */
  indexPinch: GestureState;
  /** Middle + thumb pinch. */
  middlePinch: GestureState;
  /** Ring + thumb pinch. */
  ringPinch: GestureState;
  /** Pinky + thumb pinch. */
  pinkyPinch: GestureState;
  /** Palm facing toward the user's head (dwell-filtered). */
  palmFacingHead: GestureState;
  /** True while index & thumb are actively closing toward a pinch (for ray stabilization). */
  indexPinchApproaching: boolean;
  /** Recent closing velocity of `graspCurl` (units/sec, positive = closing). */
  graspCurlVelocity: number;
  /** Poke evidence after subtracting index-fold and coordinated closing/active-grab evidence. */
  pokeConfidence: number;
  /** Accumulated transverse hand approach evidence; neutral when still or history is short. */
  pokeSidewaysApproach: number;
};

/** Touch intent competes with an unfolding grab, before snapGrab has fully engaged. */
export function computePokeConfidence(
  current: HandFrameFeatures,
  previous: HandFrameFeatures | null,
  grabbing: boolean,
  sidewaysApproach = 0,
): number {
  if (grabbing) return 0;
  const indexFold = smoothstep(0.25, 0.65, current.indexCurl);
  let closingImpulse = 0;
  if (previous) {
    const dt = (current.timestampMs - previous.timestampMs) / 1000;
    if (dt >= 0.025 && dt <= 0.12) {
      const delta = Math.min(
        current.middleCurl - previous.middleCurl,
        current.ringCurl - previous.ringCurl,
        current.pinkyCurl - previous.pinkyCurl,
      );
      closingImpulse = smoothstep(0.8, 4, delta / dt) * smoothstep(0.02, 0.12, delta);
    }
  }
  // Already-closed fingers with an extended index still allow normal pokes.
  return (1 - indexFold) * (1 - closingImpulse) * (1 - 0.45 * clamp01(sidewaysApproach));
}

/** Causal orientation history: a transverse approach weakens poke intent, never vetoes it alone. */
export class PokeApproachTracker {
  private samples = Array.from({ length: 32 }, () => ({
    t: 0, x: 0, y: 0, z: 0, dx: 0, dy: 0, dz: 0, lateral: 0,
  }));
  private head = 0;
  private count = 0;

  reset(): void { this.head = 0; this.count = 0; }

  update(joints: Float32Array, f: HandFrameFeatures): number {
    const latest = this.count ? this.samples[(this.head + 31) % 32]! : null;
    if (latest && (f.timestampMs <= latest.t || f.timestampMs - latest.t > 140)) this.reset();
    let ref = this.count ? this.samples[(this.head + 31) % 32]! : null;
    for (let i = 1; i < this.count; i++) {
      const sample = this.samples[(this.head + 31 - i) % 32]!;
      if (Math.abs(sample.t - (f.timestampMs - 80)) <= Math.abs(ref!.t - (f.timestampMs - 80))) {
        ref = sample;
      } else break;
    }
    const dx = joints[JOINT.INDEX_TIP * 16 + 12]! - joints[JOINT.INDEX_DISTAL * 16 + 12]!;
    const dy = joints[JOINT.INDEX_TIP * 16 + 13]! - joints[JOINT.INDEX_DISTAL * 16 + 13]!;
    const dz = joints[JOINT.INDEX_TIP * 16 + 14]! - joints[JOINT.INDEX_DISTAL * 16 + 14]!;
    let lateral = 0;
    if (ref) {
      const dt = (f.timestampMs - ref.t) / 1000;
      if (dt >= 0.025 && dt <= 0.14) {
        const vx = (f.wristX - ref.x) / dt;
        const vy = (f.wristY - ref.y) / dt;
        const vz = (f.wristZ - ref.z) / dt;
        const speed = Math.hypot(vx, vy, vz);
        const ax = dx + ref.dx, ay = dy + ref.dy, az = dz + ref.dz;
        const length = Math.hypot(ax, ay, az);
        if (speed > 1e-5 && length > 1e-6) {
          // Absolute alignment avoids interpreting a straight poke's withdrawal as a sideways grab.
          const axial = Math.abs((ax * vx + ay * vy + az * vz) / (length * speed));
          lateral = (1 - smoothstep(0.25, 0.8, axial)) * smoothstep(0.03, 0.18, speed);
        }
      }
    }
    const slot = this.samples[this.head]!;
    slot.t = f.timestampMs; slot.x = f.wristX; slot.y = f.wristY; slot.z = f.wristZ;
    slot.dx = dx; slot.dy = dy; slot.dz = dz; slot.lateral = lateral;
    this.head = (this.head + 1) % 32;
    this.count = Math.min(32, this.count + 1);
    let weighted = 0, duration = 0;
    let newer = slot;
    for (let i = 1; i < this.count; i++) {
      const older = this.samples[(this.head + 31 - i) % 32]!;
      if (f.timestampMs - older.t > 160) break;
      const dt = Math.min(40, newer.t - older.t);
      weighted += 0.5 * (newer.lateral + older.lateral) * dt;
      duration += dt;
      newer = older;
    }
    return weighted / Math.max(1, duration) * smoothstep(30, 90, duration);
  }
}

export type HandGestureConfig = {
  /** History buffer capacity in frames (default 32 ≈ 440 ms at 72 Hz). */
  historyCapacity: number;
  /** Lookback window (ms) for scoring an open -> closed snap transition. */
  snapWindowMs: number;
  /** Overall combined confidence `[0, 1]` required to engage `snapGrab`. */
  snapConfidenceThreshold: number;
  /** Lookback window (ms) in which wrist speed is evaluated for hand stabilization. */
  snapHandSettleWindowMs: number;
  /** Window (ms) in which the opposite hand's snap impulse boosts 2-hand grab confidence. */
  snapBimanualWindowMs: number;
  /** Closed-pose settle ramp duration (ms) for full settle evidence (~2 frames at 72 Hz). */
  snapSettleMs: number;
  /** Hysteresis release threshold for `snapGrab`. */
  snapReleaseThreshold: number;
  /** Reference closed curl used when checking fast-open release. */
  snapCloseThreshold: number;
  /** Fast opening velocity (`graspCurl / sec`, negative) that releases `snapGrab` early. */
  snapFastOpenVelocity: number;
  /** Index pinch engage distance (normalized by `handScale`, ~2.5 cm on average hand). */
  indexPinchCloseNorm: number;
  /** Index pinch release distance (normalized by `handScale`). */
  indexPinchReleaseNorm: number;
  /** Index pinch approaching distance threshold (normalized by `handScale`). */
  indexPinchApproachNorm: number;
  /** Other-finger pinch engage distance (normalized by `handScale`). */
  fingerPinchCloseNorm: number;
  /** Other-finger pinch release distance (normalized by `handScale`). */
  fingerPinchReleaseNorm: number;
  /** Minimum palm-to-head dot product to consider palm facing head. */
  palmFacingDotThreshold: number;
  /** Dwell time (ms) before `palmFacingHead` activates. */
  palmFacingDwellMs: number;
};

export const DEFAULT_HAND_GESTURE_CONFIG: HandGestureConfig = {
  historyCapacity: 32,
  snapWindowMs: 260,
  snapConfidenceThreshold: 0.60,
  snapHandSettleWindowMs: 80,
  snapBimanualWindowMs: 180,
  snapSettleMs: 32,
  snapReleaseThreshold: 0.38,
  snapCloseThreshold: 0.56,
  snapFastOpenVelocity: -1.8,
  indexPinchCloseNorm: 0.30,
  indexPinchReleaseNorm: 0.46,
  indexPinchApproachNorm: 0.65,
  fingerPinchCloseNorm: 0.30,
  fingerPinchReleaseNorm: 0.46,
  palmFacingDotThreshold: 0.55,
  palmFacingDwellMs: 80,
};

function createEmptyFeatures(): HandFrameFeatures {
  return {
    timestampMs: 0,
    handScale: 0.085,
    thumbCurl: 0,
    indexCurl: 0,
    middleCurl: 0,
    ringCurl: 0,
    pinkyCurl: 0,
    graspCurl: 0,
    indexPinchNorm: 1,
    middlePinchNorm: 1,
    ringPinchNorm: 1,
    pinkyPinchNorm: 1,
    wristX: 0,
    wristY: 0,
    wristZ: 0,
    wristSpeed: 0,
    palmNormalX: 0,
    palmNormalY: 0,
    palmNormalZ: 0,
    palmFacingHead: 0,
  };
}

function copyFeatures(dst: HandFrameFeatures, src: HandFrameFeatures): void {
  dst.timestampMs = src.timestampMs;
  dst.handScale = src.handScale;
  dst.thumbCurl = src.thumbCurl;
  dst.indexCurl = src.indexCurl;
  dst.middleCurl = src.middleCurl;
  dst.ringCurl = src.ringCurl;
  dst.pinkyCurl = src.pinkyCurl;
  dst.graspCurl = src.graspCurl;
  dst.indexPinchNorm = src.indexPinchNorm;
  dst.middlePinchNorm = src.middlePinchNorm;
  dst.ringPinchNorm = src.ringPinchNorm;
  dst.pinkyPinchNorm = src.pinkyPinchNorm;
  dst.wristX = src.wristX;
  dst.wristY = src.wristY;
  dst.wristZ = src.wristZ;
  dst.wristSpeed = src.wristSpeed;
  dst.palmNormalX = src.palmNormalX;
  dst.palmNormalY = src.palmNormalY;
  dst.palmNormalZ = src.palmNormalZ;
  dst.palmFacingHead = src.palmFacingHead;
}

function createEmptySnapGrabSignals(): SnapGrabSignals {
  return {
    close: 0,
    priorOpen: 0,
    velocity: 0,
    synchrony: 0,
    handStability: 0,
    settle: 0,
    bimanual: 0,
    proximity: 0,
    confidence: 0,
  };
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function createEmptyGestureState(): GestureState {
  return {
    active: false,
    strength: 0,
    justStarted: false,
    justEnded: false,
    holdMs: 0,
  };
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function jointDist(m: Float32Array, a: number, b: number): number {
  const ao = a * 16 + 12;
  const bo = b * 16 + 12;
  return Math.hypot(
    m[bo]! - m[ao]!,
    m[bo + 1]! - m[ao + 1]!,
    m[bo + 2]! - m[ao + 2]!,
  );
}

/**
 * Angle-based finger curl `[0, 1]` from 4 consecutive joints along a finger
 * (metacarpal -> proximal -> intermediate -> distal -> tip).
 * 0 = straight (dot = 1), 1 = curled ~180° total across joints.
 */
function computeFingerCurl(
  m: Float32Array,
  j0: number,
  j1: number,
  j2: number,
  j3: number,
  j4?: number,
): number {
  const segmentDot = (a: number, b: number, c: number): number => {
    const ao = a * 16 + 12;
    const bo = b * 16 + 12;
    const co = c * 16 + 12;
    const v1x = m[bo]! - m[ao]!;
    const v1y = m[bo + 1]! - m[ao + 1]!;
    const v1z = m[bo + 2]! - m[ao + 2]!;
    const v2x = m[co]! - m[bo]!;
    const v2y = m[co + 1]! - m[bo + 1]!;
    const v2z = m[co + 2]! - m[bo + 2]!;
    const l1 = Math.hypot(v1x, v1y, v1z);
    const l2 = Math.hypot(v2x, v2y, v2z);
    if (l1 < 1e-5 || l2 < 1e-5) return 1;
    return Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y + v1z * v2z) / (l1 * l2)));
  };

  // Sum flexion angles (radians) at each knuckle along the chain.
  let totalBendRad = Math.acos(segmentDot(j0, j1, j2)) + Math.acos(segmentDot(j1, j2, j3));
  let maxBendRad = 2.1; // ~120° for 2-knuckle thumb
  if (j4 !== undefined) {
    totalBendRad += Math.acos(segmentDot(j2, j3, j4));
    maxBendRad = 3.2; // ~185° across MCP+PIP+DIP for fingers
  }
  // Subtract a small natural resting-straight angle (~0.25 rad) so an open hand reads ~0.
  return clamp01((totalBendRad - 0.25) / (maxBendRad - 0.25));
}

/**
 * Extracts kinematic features from 25 WebXR joint world matrices into `out` (zero allocations).
 */
export function extractHandFeatures(
  jointMatrices: Float32Array,
  side: HandSide,
  timestampMs: number,
  out: HandFrameFeatures,
  headPos?: readonly [number, number, number] | Float32Array | null,
): boolean {
  if (jointMatrices.length < WEBXR_HAND_JOINT_COUNT * 16) return false;

  const wx = jointMatrices[JOINT.WRIST * 16 + 12]!;
  const wy = jointMatrices[JOINT.WRIST * 16 + 13]!;
  const wz = jointMatrices[JOINT.WRIST * 16 + 14]!;
  if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) return false;

  // Anatomical scale: wrist -> middle-proximal is very stable (~8.5-9.5 cm) across hand poses.
  const rawScale = jointDist(jointMatrices, JOINT.WRIST, JOINT.MIDDLE_PROXIMAL);
  const handScale = rawScale > 0.04 && rawScale < 0.16 ? rawScale : 0.085;

  out.timestampMs = timestampMs;
  out.handScale = handScale;
  out.wristX = wx;
  out.wristY = wy;
  out.wristZ = wz;
  out.wristSpeed = 0;

  out.thumbCurl = computeFingerCurl(
    jointMatrices,
    JOINT.THUMB_METACARPAL,
    JOINT.THUMB_PROXIMAL,
    JOINT.THUMB_DISTAL,
    JOINT.THUMB_TIP,
  );
  out.indexCurl = computeFingerCurl(
    jointMatrices,
    JOINT.INDEX_METACARPAL,
    JOINT.INDEX_PROXIMAL,
    JOINT.INDEX_INTERMEDIATE,
    JOINT.INDEX_DISTAL,
    JOINT.INDEX_TIP,
  );
  out.middleCurl = computeFingerCurl(
    jointMatrices,
    JOINT.MIDDLE_METACARPAL,
    JOINT.MIDDLE_PROXIMAL,
    JOINT.MIDDLE_INTERMEDIATE,
    JOINT.MIDDLE_DISTAL,
    JOINT.MIDDLE_TIP,
  );
  out.ringCurl = computeFingerCurl(
    jointMatrices,
    JOINT.RING_METACARPAL,
    JOINT.RING_PROXIMAL,
    JOINT.RING_INTERMEDIATE,
    JOINT.RING_DISTAL,
    JOINT.RING_TIP,
  );
  out.pinkyCurl = computeFingerCurl(
    jointMatrices,
    JOINT.PINKY_METACARPAL,
    JOINT.PINKY_PROXIMAL,
    JOINT.PINKY_INTERMEDIATE,
    JOINT.PINKY_DISTAL,
    JOINT.PINKY_TIP,
  );
  out.graspCurl = (out.middleCurl + out.ringCurl + out.pinkyCurl) / 3;

  const invScale = 1 / handScale;
  out.indexPinchNorm = jointDist(jointMatrices, JOINT.THUMB_TIP, JOINT.INDEX_TIP) * invScale;
  out.middlePinchNorm = jointDist(jointMatrices, JOINT.THUMB_TIP, JOINT.MIDDLE_TIP) * invScale;
  out.ringPinchNorm = jointDist(jointMatrices, JOINT.THUMB_TIP, JOINT.RING_TIP) * invScale;
  out.pinkyPinchNorm = jointDist(jointMatrices, JOINT.THUMB_TIP, JOINT.PINKY_TIP) * invScale;

  // Palm normal from triangle (wrist, index_proximal, pinky_proximal).
  const io = JOINT.INDEX_PROXIMAL * 16 + 12;
  const po = JOINT.PINKY_PROXIMAL * 16 + 12;
  const ax = jointMatrices[io]! - wx;
  const ay = jointMatrices[io + 1]! - wy;
  const az = jointMatrices[io + 2]! - wz;
  const bx = jointMatrices[po]! - wx;
  const by = jointMatrices[po + 1]! - wy;
  const bz = jointMatrices[po + 2]! - wz;
  // Cross product sign flips between left & right hand so normal points OUT of the palm.
  const sign = side === "left" ? 1 : -1;
  let nx = sign * (ay * bz - az * by);
  let ny = sign * (az * bx - ax * bz);
  let nz = sign * (ax * by - ay * bx);
  const nLen = Math.hypot(nx, ny, nz);
  if (nLen > 1e-5) {
    nx /= nLen;
    ny /= nLen;
    nz /= nLen;
  } else {
    nx = 0;
    ny = 0;
    nz = 0;
  }
  out.palmNormalX = nx;
  out.palmNormalY = ny;
  out.palmNormalZ = nz;

  if (headPos && nLen > 1e-5) {
    const hx = headPos[0]! - wx;
    const hy = headPos[1]! - wy;
    const hz = headPos[2]! - wz;
    const hLen = Math.hypot(hx, hy, hz);
    out.palmFacingHead = hLen > 1e-4 ? (nx * hx + ny * hy + nz * hz) / hLen : 0;
  } else {
    out.palmFacingHead = 0;
  }

  return true;
}

/**
 * Stateful, temporally-aware gesture tracker for one `XRHand`.
 *
 * Uses a preallocated circular history buffer to evaluate snap velocities,
 * prior-open requirements, dwell times, and hysteresis without per-frame GC.
 */
export class XRHandGestureTracker {
  readonly side: HandSide;
  readonly config: HandGestureConfig;
  private readonly history: HandFrameFeatures[];
  private historyHead = 0;
  private historyCount = 0;
  private palmFacingStartMs: number | null = null;
  private closedSinceMs: number | null = null;
  private peakFingerEvidence = 0;
  private peakFingerEvidenceMs = -1e9;
  private readonly scratch = createEmptyFeatures();
  private pokeApproach = new PokeApproachTracker();

  readonly snapshot: HandGestureSnapshot;

  constructor(side: HandSide, config?: Partial<HandGestureConfig>) {
    this.side = side;
    this.config = { ...DEFAULT_HAND_GESTURE_CONFIG, ...config };
    this.history = Array.from(
      { length: this.config.historyCapacity },
      () => createEmptyFeatures(),
    );
    this.snapshot = {
      side,
      valid: false,
      features: createEmptyFeatures(),
      snapGrab: createEmptyGestureState(),
      snapGrabSignals: createEmptySnapGrabSignals(),
      indexPinch: createEmptyGestureState(),
      middlePinch: createEmptyGestureState(),
      ringPinch: createEmptyGestureState(),
      pinkyPinch: createEmptyGestureState(),
      palmFacingHead: createEmptyGestureState(),
      indexPinchApproaching: false,
      graspCurlVelocity: 0,
      pokeConfidence: 0,
      pokeSidewaysApproach: 0,
    };
  }

  /** Reset all history and active gesture states (e.g. on tracking loss). */
  reset(): void {
    this.historyHead = 0;
    this.historyCount = 0;
    this.snapshot.pokeConfidence = 0;
    this.snapshot.pokeSidewaysApproach = 0;
    this.pokeApproach?.reset();
    this.palmFacingStartMs = null;
    this.closedSinceMs = null;
    this.peakFingerEvidence = 0;
    this.peakFingerEvidenceMs = -1e9;
    this.snapshot.valid = false;
    this.snapshot.indexPinchApproaching = false;
    this.snapshot.graspCurlVelocity = 0;
    if (this.snapshot.snapGrabSignals) {
      this.snapshot.snapGrabSignals.close = 0;
      this.snapshot.snapGrabSignals.priorOpen = 0;
      this.snapshot.snapGrabSignals.velocity = 0;
      this.snapshot.snapGrabSignals.synchrony = 0;
      this.snapshot.snapGrabSignals.handStability = 0;
      this.snapshot.snapGrabSignals.settle = 0;
      this.snapshot.snapGrabSignals.bimanual = 0;
      this.snapshot.snapGrabSignals.proximity = 0;
      this.snapshot.snapGrabSignals.confidence = 0;
    }
    const clear = (g: GestureState) => {
      g.justEnded = g.active;
      g.justStarted = false;
      g.active = false;
      g.strength = 0;
      g.holdMs = 0;
    };
    clear(this.snapshot.snapGrab);
    clear(this.snapshot.indexPinch);
    clear(this.snapshot.middlePinch);
    clear(this.snapshot.ringPinch);
    clear(this.snapshot.pinkyPinch);
    clear(this.snapshot.palmFacingHead);
  }

  /**
   * Returns `[0, 1]` bimanual grab support this hand provides to the opposite hand at `timestampMs`.
   * High when this hand is already actively grabbing or just executed a strong 3-finger snap.
   */
  getBimanualSupportAt(timestampMs: number): number {
    if (!this.snapshot.valid) return 0;
    if (this.snapshot.snapGrab.active) return 1;
    const winMs = this.config.snapBimanualWindowMs ??
      DEFAULT_HAND_GESTURE_CONFIG.snapBimanualWindowMs;
    if (timestampMs - this.peakFingerEvidenceMs <= winMs) {
      return smoothstep(0.55, 0.85, this.peakFingerEvidence);
    }
    return 0;
  }

  /**
   * Feed one frame of 25 WebXR joint world matrices and update {@link snapshot}.
   * Optionally pass the opposite hand's tracker (`peer`) for bimanual 2-hand grab coupling
   * and `targetProximity` in `[0, 1]` (how physically close the hand is to a grabbable object/edge).
   */
  update(
    jointMatrices: Float32Array,
    timestampMs: number,
    headPos?: readonly [number, number, number] | Float32Array | null,
    peer?: XRHandGestureTracker | null,
    targetProximity = 0,
  ): HandGestureSnapshot {
    if (!extractHandFeatures(jointMatrices, this.side, timestampMs, this.scratch, headPos)) {
      this.snapshot.valid = false;
      return this.snapshot;
    }

    // Estimate wrist speed against sample ~50 ms ago (or oldest available).
    const refSample = this.sampleAtOffsetMs(timestampMs, 50);
    if (refSample && timestampMs > refSample.timestampMs) {
      const dtSec = (timestampMs - refSample.timestampMs) / 1000;
      this.scratch.wristSpeed = Math.hypot(
        this.scratch.wristX - refSample.wristX,
        this.scratch.wristY - refSample.wristY,
        this.scratch.wristZ - refSample.wristZ,
      ) / dtSec;
    }

    // Push into ring buffer.
    const slot = this.history[this.historyHead]!;
    copyFeatures(slot, this.scratch);
    this.historyHead = (this.historyHead + 1) % this.history.length;
    if (this.historyCount < this.history.length) this.historyCount++;

    copyFeatures(this.snapshot.features, this.scratch);
    this.snapshot.valid = true;

    const dtMs = this.historyCount >= 2
      ? Math.max(0, timestampMs - this.sampleAtIndex(1)!.timestampMs)
      : 0;

    this.updateSnapGrab(timestampMs, dtMs, peer ?? null, clamp01(targetProximity));
    // Lazy initialization also supports instances retained across hot reload.
    this.pokeApproach ??= new PokeApproachTracker();
    this.snapshot.pokeSidewaysApproach = this.pokeApproach.update(jointMatrices, this.scratch);
    this.snapshot.pokeConfidence = computePokeConfidence(
      this.scratch, this.sampleAtOffsetMs(timestampMs, 50), this.snapshot.snapGrab.active,
      this.snapshot.pokeSidewaysApproach,
    );
    this.updatePinch(
      this.snapshot.indexPinch,
      this.scratch.indexPinchNorm,
      this.config.indexPinchCloseNorm,
      this.config.indexPinchReleaseNorm,
      dtMs,
    );
    this.updatePinch(
      this.snapshot.middlePinch,
      this.scratch.middlePinchNorm,
      this.config.fingerPinchCloseNorm,
      this.config.fingerPinchReleaseNorm,
      dtMs,
    );
    this.updatePinch(
      this.snapshot.ringPinch,
      this.scratch.ringPinchNorm,
      this.config.fingerPinchCloseNorm,
      this.config.fingerPinchReleaseNorm,
      dtMs,
    );
    this.updatePinch(
      this.snapshot.pinkyPinch,
      this.scratch.pinkyPinchNorm,
      this.config.fingerPinchCloseNorm,
      this.config.fingerPinchReleaseNorm,
      dtMs,
    );
    this.updateIndexPinchApproaching(timestampMs);
    this.updatePalmFacing(timestampMs, dtMs);

    return this.snapshot;
  }

  /**
   * Returns the sample `stepsBack` frames ago (`0` = latest, `1` = previous frame).
   */
  sampleAtIndex(stepsBack: number): HandFrameFeatures | null {
    if (stepsBack < 0 || stepsBack >= this.historyCount) return null;
    const idx = (this.historyHead - 1 - stepsBack + this.history.length) % this.history.length;
    return this.history[idx]!;
  }

  /**
   * Returns the sample closest to `timestampMs - offsetMs` (not older than the buffer).
   */
  sampleAtOffsetMs(timestampMs: number, offsetMs: number): HandFrameFeatures | null {
    if (this.historyCount === 0) return null;
    const target = timestampMs - offsetMs;
    let best = this.sampleAtIndex(0)!;
    let bestDiff = Math.abs(best.timestampMs - target);
    for (let i = 1; i < this.historyCount; i++) {
      const s = this.sampleAtIndex(i)!;
      const diff = Math.abs(s.timestampMs - target);
      if (diff <= bestDiff) {
        best = s;
        bestDiff = diff;
      } else {
        break;
      }
    }
    return best;
  }

  /**
   * Evaluates temporal `snapGrab` using a continuous multi-signal confidence model
   * rather than brittle hard boolean thresholds.
   *
   * Combines smooth `[0, 1]` evidence scores across all grab properties:
   * - `close`: how firmly closed middle + ring + pinky are now
   * - `priorOpen`: how open those fingers were before the snap
   * - `velocity`: closing impulse speed (`graspCurl / s`)
   * - `synchrony`: coherent open pre-pose, simultaneous 3-finger motion, coherent closed pose
   * - `handStability`: wrist slowing/stabilizing in 3D space before/at the snap
   * - `settle`: brief closed-pose stability (rejects 1-frame spikes; scales latency with certainty)
   */
  private updateSnapGrab(
    timestampMs: number,
    dtMs: number,
    peer: XRHandGestureTracker | null,
    targetProximity: number,
  ): void {
    const g = this.snapshot.snapGrab;
    const f = this.scratch;
    const curr = f.graspCurl;
    const cfg = this.config;

    let recentVel = 0;
    const velRef = this.sampleAtOffsetMs(timestampMs, 75);
    if (velRef && timestampMs > velRef.timestampMs) {
      recentVel = (curr - velRef.graspCurl) / ((timestampMs - velRef.timestampMs) / 1000);
    }
    this.snapshot.graspCurlVelocity = recentVel;

    // Hot-reload safe fallbacks for live instances constructed before new config/snapshot fields.
    const snapWindowMs = cfg.snapWindowMs ?? DEFAULT_HAND_GESTURE_CONFIG.snapWindowMs;
    const snapConfidenceThreshold = cfg.snapConfidenceThreshold ??
      DEFAULT_HAND_GESTURE_CONFIG.snapConfidenceThreshold;
    const snapHandSettleWindowMs = cfg.snapHandSettleWindowMs ??
      DEFAULT_HAND_GESTURE_CONFIG.snapHandSettleWindowMs;
    const snapBimanualWindowMs = cfg.snapBimanualWindowMs ??
      DEFAULT_HAND_GESTURE_CONFIG.snapBimanualWindowMs;
    const snapSettleMs = cfg.snapSettleMs ?? DEFAULT_HAND_GESTURE_CONFIG.snapSettleMs;

    if (curr >= 0.48) {
      if (this.closedSinceMs == null) this.closedSinceMs = timestampMs;
    } else {
      this.closedSinceMs = null;
    }

    const currSpread = Math.max(f.middleCurl, f.ringCurl, f.pinkyCurl) -
      Math.min(f.middleCurl, f.ringCurl, f.pinkyCurl);
    const closeScore = smoothstep(0.46, 0.72, curr);
    const postCoherence = smoothstep(0.44, 0.14, currSpread);

    // Recent wrist spatial stabilization: blend current speed with mean over last snapHandSettleWindowMs.
    // (Using recent mean instead of historical min prevents an accelerating arm-raise from scoring high
    // just because the hand was still 150 ms ago.)
    let wsSum = f.wristSpeed;
    let wsCount = 1;
    const handCutoff = timestampMs - snapHandSettleWindowMs;
    for (let i = 1; i < this.historyCount; i++) {
      const s = this.sampleAtIndex(i)!;
      if (s.timestampMs < handCutoff) break;
      wsSum += s.wristSpeed;
      wsCount++;
    }
    const effWristSpeed = 0.5 * f.wristSpeed + 0.5 * (wsSum / wsCount);
    const handStabilityScore = smoothstep(0.55, 0.10, effWristSpeed);

    // Bimanual & spatial proximity support:
    // - If the peer hand is actively grabbing or also snapping closed right now, relax wrist-stillness
    //   so moving 2-hand scale/move grabs engage in unison.
    // - If the hand is physically right next to a grabbable surface/edge (`targetProximity`), relax
    //   wrist-stillness so fast direct snatch-grabs succeed while mid-air pointing shifts stay rejected.
    const bimanualScore = peer ? peer.getBimanualSupportAt(timestampMs) : 0;
    const proximityScore = clamp01(targetProximity);
    const effHandStability = Math.max(
      handStabilityScore,
      0.88 * bimanualScore,
      0.85 * proximityScore,
    );
    const handFactor = 0.45 + 0.55 * effHandStability;

    // Closed-pose settle evidence (ramps smoothly over snapSettleMs; drops if reopening).
    const holdClosedMs = this.closedSinceMs != null ? Math.max(0, timestampMs - this.closedSinceMs) : 0;
    const settleScore = (snapSettleMs <= 0 ? 1 : smoothstep(0, snapSettleMs, holdClosedMs)) *
      smoothstep(-1.5, -0.1, recentVel);
    // Caps 0-ms single-frame spikes at 0.55 (< 0.60 threshold), then ramps to 1.0 as pose settles.
    const settleFactor = 0.55 + 0.45 * settleScore;

    // Scan lookback window for the strongest open -> closed transition evidence.
    let bestConfidence = 0;
    let bestFingerEvidence = 0;
    let bestPriorOpen = 0;
    let bestVelocity = 0;
    let bestSynchrony = 0;

    if (closeScore > 0) {
      const cutoff = timestampMs - snapWindowMs;
      for (let i = 1; i < this.historyCount; i++) {
        const s = this.sampleAtIndex(i)!;
        if (s.timestampMs < cutoff) break;
        const dtSec = (timestampMs - s.timestampMs) / 1000;
        if (dtSec < 0.025) continue;
        const priorOpenScore = smoothstep(0.50, 0.25, s.graspCurl);
        if (priorOpenScore <= 0) continue;

        const vel = (curr - s.graspCurl) / dtSec;
        const velocityScore = smoothstep(1.8, 6.0, vel);

        const preSpread = Math.max(s.middleCurl, s.ringCurl, s.pinkyCurl) -
          Math.min(s.middleCurl, s.ringCurl, s.pinkyCurl);
        const preCoherence = smoothstep(0.42, 0.14, preSpread);

        const dm = f.middleCurl - s.middleCurl;
        const dr = f.ringCurl - s.ringCurl;
        const dp = f.pinkyCurl - s.pinkyCurl;
        const minDelta = Math.min(dm, dr, dp);
        const maxDelta = Math.max(dm, dr, dp);
        const deltaScore = smoothstep(0.10, 0.35, minDelta);
        const ratioScore = maxDelta > 1e-4 ? smoothstep(0.30, 0.75, minDelta / maxDelta) : 0;
        const synchronyScore =
          0.25 * preCoherence +
          0.25 * postCoherence +
          0.25 * deltaScore +
          0.25 * ratioScore;

        const velFactor = 0.35 + 0.65 * velocityScore;
        const fingerEvidence = priorOpenScore *
          (0.22 * closeScore + 0.42 * velocityScore + 0.36 * synchronyScore) *
          velFactor;
        if (fingerEvidence > bestFingerEvidence) {
          bestFingerEvidence = fingerEvidence;
        }

        const impulseEvidence =
          0.18 * closeScore +
          0.34 * velocityScore +
          0.28 * synchronyScore +
          0.20 * effHandStability;
        const confidence = priorOpenScore * impulseEvidence * velFactor * handFactor * settleFactor;
        if (confidence > bestConfidence) {
          bestConfidence = confidence;
          bestPriorOpen = priorOpenScore;
          bestVelocity = velocityScore;
          bestSynchrony = synchronyScore;
        }
      }
    }

    // Publish this hand's recent finger-snap impulse so the peer hand can couple within snapBimanualWindowMs.
    if (
      bestFingerEvidence >= 0.60 &&
      (timestampMs - (this.peakFingerEvidenceMs ?? -1e9) > snapBimanualWindowMs ||
        bestFingerEvidence >= (this.peakFingerEvidence ?? 0))
    ) {
      this.peakFingerEvidence = bestFingerEvidence;
      this.peakFingerEvidenceMs = timestampMs;
    } else if (timestampMs - (this.peakFingerEvidenceMs ?? -1e9) > snapBimanualWindowMs) {
      this.peakFingerEvidence = 0;
    }

    const sig = this.snapshot.snapGrabSignals;
    if (sig) {
      sig.close = closeScore;
      sig.priorOpen = bestPriorOpen;
      sig.velocity = bestVelocity;
      sig.synchrony = bestSynchrony;
      sig.handStability = handStabilityScore;
      sig.settle = settleScore;
      sig.bimanual = bimanualScore;
      sig.proximity = proximityScore;
      sig.confidence = bestConfidence;
    }

    const wasActive = g.active;
    let nextActive = wasActive;

    if (!wasActive) {
      if (bestConfidence >= snapConfidenceThreshold) {
        nextActive = true;
      }
    } else {
      const openedPastThreshold = curr < cfg.snapReleaseThreshold;
      const snappedOpen = recentVel <= cfg.snapFastOpenVelocity && curr < cfg.snapCloseThreshold;
      if (openedPastThreshold || snappedOpen) {
        nextActive = false;
      }
    }

    g.justStarted = !wasActive && nextActive;
    g.justEnded = wasActive && !nextActive;
    g.active = nextActive;
    g.strength = nextActive
      ? clamp01(
        (curr - cfg.snapReleaseThreshold) / (cfg.snapCloseThreshold - cfg.snapReleaseThreshold),
      )
      : bestConfidence;
    g.holdMs = nextActive ? (wasActive ? g.holdMs + dtMs : 0) : 0;
  }

  private updatePinch(
    g: GestureState,
    normDist: number,
    closeNorm: number,
    releaseNorm: number,
    dtMs: number,
  ): void {
    const wasActive = g.active;
    const nextActive = wasActive ? normDist < releaseNorm : normDist <= closeNorm;
    g.justStarted = !wasActive && nextActive;
    g.justEnded = wasActive && !nextActive;
    g.active = nextActive;
    g.strength = clamp01((releaseNorm - normDist) / (releaseNorm - closeNorm));
    g.holdMs = nextActive ? (wasActive ? g.holdMs + dtMs : 0) : 0;
  }

  private updateIndexPinchApproaching(timestampMs: number): void {
    const curr = this.scratch.indexPinchNorm;
    if (this.snapshot.indexPinch.active) {
      this.snapshot.indexPinchApproaching = true;
      return;
    }
    if (curr >= this.config.indexPinchApproachNorm) {
      this.snapshot.indexPinchApproaching = false;
      return;
    }
    const prev = this.sampleAtOffsetMs(timestampMs, 60);
    if (!prev || timestampMs <= prev.timestampMs) {
      this.snapshot.indexPinchApproaching = false;
      return;
    }
    const closingRate = (prev.indexPinchNorm - curr) / ((timestampMs - prev.timestampMs) / 1000);
    this.snapshot.indexPinchApproaching = closingRate > 0.35;
  }

  private updatePalmFacing(timestampMs: number, dtMs: number): void {
    const g = this.snapshot.palmFacingHead;
    const facing = this.scratch.palmFacingHead >= this.config.palmFacingDotThreshold;
    if (facing) {
      if (this.palmFacingStartMs === null) this.palmFacingStartMs = timestampMs;
    } else {
      this.palmFacingStartMs = null;
    }
    const wasActive = g.active;
    const nextActive = facing &&
      this.palmFacingStartMs !== null &&
      timestampMs - this.palmFacingStartMs >= this.config.palmFacingDwellMs;
    g.justStarted = !wasActive && nextActive;
    g.justEnded = wasActive && !nextActive;
    g.active = nextActive;
    g.strength = clamp01(this.scratch.palmFacingHead);
    g.holdMs = nextActive ? (wasActive ? g.holdMs + dtMs : 0) : 0;
  }
}
