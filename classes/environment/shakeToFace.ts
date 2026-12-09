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

/**
 * The stroke length is what tells a shake from repositioning (a 6 cm nudge back and forth stays
 * under it). The count and window only need to rule out a slow drag back and forth: three
 * reversals in a second is a moderate 2 Hz shake, which a mouse-driven controller (the 2D lab)
 * can do too. Four in 750 ms asked for a vigorous 3 Hz shake and was too hard to trigger.
 */
export const DEFAULT_SHAKE: ShakeOptions = {
  minStroke: 0.08,
  reversals: 3,
  windowMs: 1000,
  cooldownMs: 1500,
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

const WORLD_UP = new THREE.Vector3(0, 1, 0);
const _stepTurn = new THREE.Quaternion();
const _up = new THREE.Vector3();
const _headForward = new THREE.Vector3();
const _headUp = new THREE.Vector3();
const _levelUp = new THREE.Vector3();
const _toWindow = new THREE.Vector3();
const _swing = new THREE.Quaternion();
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
 * Head pitch past which "level" loses meaning: from here to straight up (or down) the reference
 * up blends from the gravity-levelled head up into the head's own up. Measured as the length of
 * the forward vector's horizontal part, so 0.4 is about 66° and 0.15 about 81°.
 */
const LEVEL_FULL = 0.4;
const LEVEL_NONE = 0.15;

/**
 * The up a window facing the head should have. Upright means upright as the viewer sees it: the
 * head's up with its roll levelled out, carried along the shortest turn from where the head looks
 * to where the window is. World up alone failed overhead, where it is nearly parallel to the line
 * of sight: there the window's roll followed the small sideways offset between head and window,
 * and turned it 15° or even upside down.
 * @returns false (leaving `out` unset) when the window is behind the head.
 */
export function viewerUp(
  headPosition: THREE.Vector3,
  headQuaternion: THREE.Quaternion,
  center: THREE.Vector3,
  out: THREE.Vector3,
): boolean {
  _headForward.set(0, 0, -1).applyQuaternion(headQuaternion);
  _toWindow.subVectors(center, headPosition).normalize();
  if (_headForward.dot(_toWindow) < -0.5) return false;
  _headUp.set(0, 1, 0).applyQuaternion(headQuaternion);
  // World up minus its part along the line of sight: the head's up with no roll.
  _levelUp.copy(WORLD_UP).addScaledVector(_headForward, -_headForward.y);
  const level = _levelUp.length();
  const t = Math.min(1, Math.max(0, (level - LEVEL_NONE) / (LEVEL_FULL - LEVEL_NONE)));
  if (level > 1e-6) _levelUp.divideScalar(level);
  out.copy(_headUp).lerp(_levelUp, t * t * (3 - 2 * t));
  out.addScaledVector(_headForward, -out.dot(_headForward));
  if (out.lengthSq() < 1e-12) return false;
  out.normalize().applyQuaternion(_swing.setFromUnitVectors(_headForward, _toWindow));
  return true;
}

/**
 * Turns `target` so that `face` (the window: its local +Z is the front) is upright and looks at
 * `headPosition`, rotating about the window's centre so it stays where it is. `target` is what the
 * grab moves: the window itself or a group holding it. Writes `target`'s local transform.
 * With `headQuaternion`, upright is as the viewer sees it ({@link viewerUp}); without it, or with
 * the window behind the head, it is world up.
 * @returns false when the head is (nearly) at the window centre.
 */
export function faceViewer(
  target: THREE.Object3D,
  face: THREE.Object3D,
  headPosition: THREE.Vector3,
  headQuaternion?: THREE.Quaternion,
  fraction = 1,
): boolean {
  const clampedFraction = Math.max(0, Math.min(1, fraction));
  if (clampedFraction <= 0) return false;
  target.updateWorldMatrix(true, false);
  face.updateWorldMatrix(true, false);
  const center = new THREE.Vector3().setFromMatrixPosition(face.matrixWorld);
  _toHead.subVectors(headPosition, center);
  if (_toHead.lengthSq() < 1e-6) return false;

  if (headQuaternion == null || !viewerUp(headPosition, headQuaternion, center, _up)) {
    _up.copy(WORLD_UP);
  }
  // Object3D.lookAt convention for non-cameras: +Z toward the eye.
  _look.lookAt(headPosition, center, _up);
  _wanted.setFromRotationMatrix(_look);
  face.getWorldQuaternion(_current);
  _turn.copy(_wanted).multiply(_current.invert());
  if (clampedFraction < 1) {
    _stepTurn.identity().slerp(_turn, clampedFraction);
    _turn.copy(_stepTurn);
  }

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
