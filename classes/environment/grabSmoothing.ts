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
 * Blends `target.position`, `target.quaternion`, and optionally `target.scale` from their previous
 * values toward their newly applied values using frame-rate-independent exponential smoothing.
 */
export function applyLaserGrabSmoothing(
  target: THREE.Object3D,
  prevPos: THREE.Vector3,
  prevQuat: THREE.Quaternion,
  amount: number,
  dtSeconds: number,
  prevScale?: THREE.Vector3,
): void {
  const { position: posAlpha, rotation: rotAlpha } = laserGrabSmoothingAlpha(amount, dtSeconds);
  if (posAlpha >= 1 && rotAlpha >= 1) return;
  target.position.set(
    prevPos.x + (target.position.x - prevPos.x) * posAlpha,
    prevPos.y + (target.position.y - prevPos.y) * posAlpha,
    prevPos.z + (target.position.z - prevPos.z) * posAlpha,
  );
  if (prevScale != null) {
    target.scale.set(
      prevScale.x + (target.scale.x - prevScale.x) * posAlpha,
      prevScale.y + (target.scale.y - prevScale.y) * posAlpha,
      prevScale.z + (target.scale.z - prevScale.z) * posAlpha,
    );
  }
  const goalX = target.quaternion.x;
  const goalY = target.quaternion.y;
  const goalZ = target.quaternion.z;
  const goalW = target.quaternion.w;
  target.quaternion.copy(prevQuat);
  _goalQuat.set(goalX, goalY, goalZ, goalW);
  target.quaternion.slerp(_goalQuat, rotAlpha);
}

const _stepTarget = new THREE.Matrix4();
const _stepPos = new THREE.Vector3();
const _stepQuat = new THREE.Quaternion();
const _stepScale = new THREE.Vector3();

/**
 * The grab smoothing a presenter runs itself, once per displayed frame, on the frame a carried
 * window hangs from (the grabbing pointer's pose). Stepping where the picture is presented, at an
 * even rate on fresh poses, is what keeps a smoothed carry from jittering: the scene worker's
 * irregular frames and the hop to another process otherwise show as uneven steps (other overlays do
 * the same: it damps in its own frame loop and sets the overlay transform there).
 */
/**
 * Smoothing (~45 ms) for a carry's hand-local offset (push/pull, straighten), absorbing 1-frame
 * IPC beats. Every presenter of one carry (display host screens, renderer UI/keyboard) must use
 * the same value, or attached items drift apart while pushing and visibly catch up on stop.
 */
export const LOCAL_OFFSET_SMOOTHING = 0.48;

export class CarrySmoother {
  private readonly position = new THREE.Vector3();
  private readonly quaternion = new THREE.Quaternion();
  private readonly scale = new THREE.Vector3(1, 1, 1);
  private started = false;
  private lastAtMs = 0;
  /** The last smoothed frame (column-major 4×4). */
  readonly frame = new THREE.Matrix4();

  /** Seeds the smoother's initial frame so frame 0 glides from the object's resting pose with zero snap. */
  seed(initial: ArrayLike<number>, nowMs: number): void {
    if (this.started) return;
    _stepTarget.fromArray(initial).decompose(this.position, this.quaternion, this.scale);
    this.started = true;
    this.lastAtMs = nowMs;
    this.frame.compose(this.position, this.quaternion, this.scale);
  }

  /** Moves toward `target` (column-major 4×4) by one frame of `amount` smoothing. */
  step(target: ArrayLike<number>, amount: number, nowMs: number): THREE.Matrix4 {
    _stepTarget.fromArray(target).decompose(_stepPos, _stepQuat, _stepScale);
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
