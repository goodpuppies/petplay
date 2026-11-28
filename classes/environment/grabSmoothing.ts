import * as THREE from "three";

const _goalQuat = new THREE.Quaternion();

/**
 * Exponential smoothing alphas for laser-grabbed windows.
 * `amount` in `0..1`: `0` disables smoothing (rigid 1:1), `0.3` is a subtle tremor filter
 * (~26 ms position / ~22 ms rotation time constant), `1.0` is heavy floaty smoothing (~140 ms).
 */
export function laserGrabSmoothingAlpha(
  amount: number,
  dtSeconds: number,
): { position: number; rotation: number } {
  const s = Math.max(0, Math.min(1, Number.isFinite(amount) ? amount : 0));
  if (s <= 0) return { position: 1, rotation: 1 };
  const dt = Math.max(0, Math.min(0.1, Number.isFinite(dtSeconds) ? dtSeconds : 1 / 72));
  const tauPos = 0.015 + 0.125 * s * s;
  const tauRot = 0.012 + 0.108 * s * s;
  return {
    position: 1 - Math.exp(-dt / tauPos),
    rotation: 1 - Math.exp(-dt / tauRot),
  };
}

/**
 * Blends `target.position` and `target.quaternion` from `(prevPos, prevQuat)` toward their newly
 * applied values using frame-rate-independent exponential smoothing.
 */
export function applyLaserGrabSmoothing(
  target: THREE.Object3D,
  prevPos: THREE.Vector3,
  prevQuat: THREE.Quaternion,
  amount: number,
  dtSeconds: number,
): void {
  const { position: posAlpha, rotation: rotAlpha } = laserGrabSmoothingAlpha(amount, dtSeconds);
  if (posAlpha >= 1 && rotAlpha >= 1) return;
  target.position.set(
    prevPos.x + (target.position.x - prevPos.x) * posAlpha,
    prevPos.y + (target.position.y - prevPos.y) * posAlpha,
    prevPos.z + (target.position.z - prevPos.z) * posAlpha,
  );
  const goalX = target.quaternion.x;
  const goalY = target.quaternion.y;
  const goalZ = target.quaternion.z;
  const goalW = target.quaternion.w;
  target.quaternion.copy(prevQuat);
  _goalQuat.set(goalX, goalY, goalZ, goalW);
  target.quaternion.slerp(_goalQuat, rotAlpha);
}

/**
 * A released smoothed carry eases from where it was shown to where the hand put it (its
 * unsmoothed frame at release), at the carry's own smoothing, for at most this long; then it
 * lands there. Below `FOLLOW_RELEASE_TIMEOUT_MS`, which waits on the renderer's ease.
 */
export const RELEASE_EASE_MAX_MS = 250;

const _convergeA = new THREE.Vector3();
const _convergeB = new THREE.Vector3();
const _convergeQa = new THREE.Quaternion();
const _convergeQb = new THREE.Quaternion();
const _convergeS = new THREE.Vector3();

/** Whether a release ease has arrived: within 0.2 mm and 0.05°. */
export function carryConverged(a: THREE.Matrix4, b: THREE.Matrix4): boolean {
  a.decompose(_convergeA, _convergeQa, _convergeS);
  b.decompose(_convergeB, _convergeQb, _convergeS);
  return _convergeA.distanceTo(_convergeB) < 2e-4 &&
    _convergeQa.angleTo(_convergeQb) < 0.05 * Math.PI / 180;
}

const _stepTarget = new THREE.Matrix4();
const _stepPos = new THREE.Vector3();
const _stepQuat = new THREE.Quaternion();
const _stepScale = new THREE.Vector3();

/**
 * The grab smoothing a presenter runs itself, once per displayed frame, on the frame a carried
 * window hangs from (the grabbing pointer's pose). Stepping where the picture is presented, at an
 * even rate on fresh poses, is what keeps a smoothed carry from jittering: the scene worker's
 * irregular frames and the hop to another process otherwise show as uneven steps (XSOverlay does
 * the same: it damps in its own frame loop and sets the overlay transform there).
 */
export class CarrySmoother {
  private readonly position = new THREE.Vector3();
  private readonly quaternion = new THREE.Quaternion();
  private readonly scale = new THREE.Vector3(1, 1, 1);
  private started = false;
  private lastAtMs = 0;
  /** The last smoothed frame (column-major 4×4). */
  readonly frame = new THREE.Matrix4();

  /** Moves toward `target` (column-major 4×4) by one frame of `amount` smoothing. */
  step(target: ArrayLike<number>, amount: number, nowMs: number): THREE.Matrix4 {
    _stepTarget.fromArray(Array.from(target, Number)).decompose(_stepPos, _stepQuat, _stepScale);
    if (!this.started) {
      this.position.copy(_stepPos);
      this.quaternion.copy(_stepQuat);
      this.scale.copy(_stepScale);
      this.started = true;
    } else {
      const alpha = laserGrabSmoothingAlpha(amount, (nowMs - this.lastAtMs) / 1000);
      this.position.lerp(_stepPos, alpha.position);
      this.scale.lerp(_stepScale, alpha.position);
      this.quaternion.slerp(_stepQuat, alpha.rotation);
    }
    this.lastAtMs = nowMs;
    return this.frame.compose(this.position, this.quaternion, this.scale);
  }
}
