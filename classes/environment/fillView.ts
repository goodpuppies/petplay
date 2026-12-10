/**
 * In 2D (the lab's mouse-driven controller), pulling a held window close snaps it to fill the
 * view instead of letting it pass through the eye. Once the window is within
 * {@link FILL_SNAP_RATIO} of the distance at which it just fits the eye's view, further pulling
 * turns it square to the view, centres it, and settles it at that distance; pulling more does
 * nothing, and pushing moves it away again as usual. `GrabBox` wires it into stick and wheel
 * push/pull.
 *
 * The view is the headset's own lens (`headsetLens.ts`), which is what the 2D page shows.
 */
import * as THREE from "three";
import type { EyeTangents } from "../headsetLens.ts";

/** Pulling within this factor of the fill distance snaps the window to fill the view. */
export const FILL_SNAP_RATIO = 1.25;
export const FILL_DURATION_MS = 200;

/** Within these of the fill pose the window counts as filling the view already. */
const SETTLED_METERS = 0.001;
const SETTLED_RADIANS = 0.002;

/**
 * Where a `width`×`height` window just fits the view, square to it: `distance` from the head to
 * its centre along the line of sight, and `up`, the centre's offset up the view (from an
 * asymmetric lens), both in metres. `depth` keeps its front face, not its centre, at the fit.
 * The 2D page shows either eye, which mirror each other sideways, so it is centred sideways and
 * fits the narrower half.
 */
export function fillPlacement(
  lens: EyeTangents,
  width: number,
  height: number,
  depth = 0,
): { distance: number; up: number } {
  const horizontal = 2 * Math.min(lens.left, lens.right);
  const vertical = lens.up + lens.down;
  const face = Math.max(width / horizontal, height / vertical);
  return { distance: face + depth / 2, up: face * (lens.up - lens.down) / 2 };
}

const _forward = new THREE.Vector3();
const _offset = new THREE.Vector3();

/** How far `center` is in front of the head, along its line of sight. */
export function distanceAlongView(
  headPosition: THREE.Vector3,
  headQuaternion: THREE.Quaternion,
  center: THREE.Vector3,
): number {
  _forward.set(0, 0, -1).applyQuaternion(headQuaternion);
  return _offset.subVectors(center, headPosition).dot(_forward);
}

/** The window's world pose when it fills the view: facing the head (+Z toward it), centred. */
export function fillPose(
  headPosition: THREE.Vector3,
  headQuaternion: THREE.Quaternion,
  placement: { distance: number; up: number },
  outPosition: THREE.Vector3,
  outQuaternion: THREE.Quaternion,
): void {
  outPosition.set(0, placement.up, -placement.distance).applyQuaternion(headQuaternion)
    .add(headPosition);
  outQuaternion.copy(headQuaternion);
}

const _boxPos = new THREE.Vector3();
const _boxQuat = new THREE.Quaternion();
const _boxScale = new THREE.Vector3();
const _nextPos = new THREE.Vector3();
const _nextQuat = new THREE.Quaternion();
const _next = new THREE.Matrix4();
const _delta = new THREE.Matrix4();
const _world = new THREE.Matrix4();

/** Whether `box` already sits at the pose within the settle tolerances. */
export function isAtPose(
  box: THREE.Object3D,
  position: THREE.Vector3,
  quaternion: THREE.Quaternion,
): boolean {
  box.updateWorldMatrix(true, false);
  box.matrixWorld.decompose(_boxPos, _boxQuat, _boxScale);
  return _boxPos.distanceTo(position) < SETTLED_METERS &&
    _boxQuat.angleTo(quaternion) < SETTLED_RADIANS;
}

/**
 * Moves `target` (what the grab moves: the window or a group holding it) so that `box` (the
 * window) goes `fraction` of the way to the given world pose, keeping its scale. Writes
 * `target`'s local transform.
 */
export function moveToward(
  target: THREE.Object3D,
  box: THREE.Object3D,
  position: THREE.Vector3,
  quaternion: THREE.Quaternion,
  fraction: number,
): void {
  const f = Math.max(0, Math.min(1, fraction));
  target.updateWorldMatrix(true, false);
  box.updateWorldMatrix(true, false);
  box.matrixWorld.decompose(_boxPos, _boxQuat, _boxScale);
  _nextPos.copy(_boxPos).lerp(position, f);
  _nextQuat.copy(_boxQuat).slerp(quaternion, f);
  _next.compose(_nextPos, _nextQuat, _boxScale);
  // The rigid motion that takes the box there, applied to the target.
  _delta.copy(box.matrixWorld).invert().premultiply(_next);
  _world.multiplyMatrices(_delta, target.matrixWorld);
  if (target.parent != null) _world.premultiply(_next.copy(target.parent.matrixWorld).invert());
  _world.decompose(target.position, target.quaternion, target.scale);
  target.updateMatrix();
  target.updateMatrixWorld(true);
}
