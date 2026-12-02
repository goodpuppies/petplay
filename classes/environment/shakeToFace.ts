/**
 * Shake a window while dragging it and it turns to face you.
 *
 * {@link ShakeDetector} watches the held window's centre for quick back-and-forth strokes;
 * {@link faceViewer} then turns the grab target, about the window's centre, so the window stands
 * upright and faces the head. `GrabBox` wires both into every free-rotating grab and re-bases the
 * grab afterwards, so the hand carries on from the new orientation.
 */
import * as THREE from "three";

export type ShakeOptions = {
  /** Shortest stroke, in metres of window travel, that counts toward a shake. */
  minStroke: number;
  /** Direction reversals needed within {@link windowMs}. Three is back-forth-back-forth. */
  reversals: number;
  windowMs: number;
  /** Quiet time after a shake before another can fire. */
  cooldownMs: number;
};

export const DEFAULT_SHAKE: ShakeOptions = {
  minStroke: 0.05,
  reversals: 3,
  windowMs: 1000,
  cooldownMs: 1200,
};

/** Movement shorter than this between samples is treated as standing still (tracking jitter). */
const STILL_METERS = 0.002;
/** A stroke direction is set once the window has moved this far from the turning point. */
const DIRECTION_METERS = 0.01;

/**
 * Counts fast direction reversals of a moving point. A slow drag, a single swing or hand tremor
 * never fires: each counted reversal needs a stroke of at least `minStroke` before it, and
 * `reversals` of them must fall within `windowMs`.
 */
export class ShakeDetector {
  private readonly last = new THREE.Vector3();
  private readonly strokeStart = new THREE.Vector3();
  private readonly strokeDir = new THREE.Vector3();
  private readonly step = new THREE.Vector3();
  private hasLast = false;
  private hasDir = false;
  private reversalTimes: number[] = [];
  private quietUntil = -Infinity;

  constructor(private readonly options: ShakeOptions = DEFAULT_SHAKE) {}

  reset(): void {
    this.hasLast = false;
    this.hasDir = false;
    this.reversalTimes = [];
  }

  /** Feed the point's world position; true once per detected shake. */
  push(position: THREE.Vector3, timeMs: number): boolean {
    if (!this.hasLast) {
      this.last.copy(position);
      this.strokeStart.copy(position);
      this.hasLast = true;
      return false;
    }
    this.step.subVectors(position, this.last);
    const stepLength = this.step.length();
    if (stepLength < STILL_METERS) return false;

    if (!this.hasDir) {
      if (position.distanceTo(this.strokeStart) >= DIRECTION_METERS) {
        this.strokeDir.subVectors(position, this.strokeStart).normalize();
        this.hasDir = true;
      }
    } else if (this.step.dot(this.strokeDir) < -0.5 * stepLength) {
      // Turned around at `last`: close the stroke there and start the next one.
      const strokeLength = this.last.distanceTo(this.strokeStart);
      if (strokeLength >= this.options.minStroke) this.reversalTimes.push(timeMs);
      this.strokeStart.copy(this.last);
      this.strokeDir.copy(this.step).normalize();
    }
    this.last.copy(position);

    const since = timeMs - this.options.windowMs;
    this.reversalTimes = this.reversalTimes.filter((t) => t >= since);
    if (timeMs < this.quietUntil || this.reversalTimes.length < this.options.reversals) {
      return false;
    }
    this.reversalTimes = [];
    this.quietUntil = timeMs + this.options.cooldownMs;
    return true;
  }
}

const _up = new THREE.Vector3(0, 1, 0);
const _toHead = new THREE.Vector3();
const _look = new THREE.Matrix4();
const _wanted = new THREE.Quaternion();
const _current = new THREE.Quaternion();
const _turn = new THREE.Quaternion();
const _targetWorldPos = new THREE.Vector3();
const _targetWorldQuat = new THREE.Quaternion();
const _targetWorldScale = new THREE.Vector3();
const _world = new THREE.Matrix4();
const _parentInverse = new THREE.Matrix4();

/**
 * Turns `target` so that `face` (the window: its local +Z is the front) is upright and looks at
 * `headPosition`, rotating about the window's centre so it stays where it is. `target` is what the
 * grab moves: the window itself or a group holding it. Writes `target`'s local transform.
 * @returns false when the head is (nearly) at the window centre.
 */
export function faceViewer(
  target: THREE.Object3D,
  face: THREE.Object3D,
  headPosition: THREE.Vector3,
): boolean {
  target.updateWorldMatrix(true, false);
  face.updateWorldMatrix(true, false);
  const center = new THREE.Vector3().setFromMatrixPosition(face.matrixWorld);
  _toHead.subVectors(headPosition, center);
  if (_toHead.lengthSq() < 1e-6) return false;

  // Object3D.lookAt convention for non-cameras: +Z toward the eye.
  _look.lookAt(headPosition, center, _up);
  _wanted.setFromRotationMatrix(_look);
  face.getWorldQuaternion(_current);
  _turn.copy(_wanted).multiply(_current.invert());

  target.matrixWorld.decompose(_targetWorldPos, _targetWorldQuat, _targetWorldScale);
  _targetWorldPos.sub(center).applyQuaternion(_turn).add(center);
  _targetWorldQuat.premultiply(_turn);
  _world.compose(_targetWorldPos, _targetWorldQuat, _targetWorldScale);
  if (target.parent != null) {
    _parentInverse.copy(target.parent.matrixWorld).invert();
    _world.premultiply(_parentInverse);
  }
  _world.decompose(target.position, target.quaternion, target.scale);
  target.updateMatrix();
  target.updateMatrixWorld(true);
  return true;
}
