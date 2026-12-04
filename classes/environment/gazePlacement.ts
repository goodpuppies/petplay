/**
 * Head-gaze placement math that works both upright (standing/sitting) and reclined/lying down
 * (looking straight up at the ceiling or straight down at the floor) with no zenith gimbal lock.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";

const WORLD_UP = new THREE.Vector3(0, 1, 0);

/**
 * Computes a right-handed orientation quaternion for a panel facing the user along their 3D gaze
 * (`-Z` along `forward`, `+Z` facing the user's eyes).
 *
 * - Near the horizon (`|forward.y| < blendStart`), `+Y` aligns with world up so small head rolls
 *   do not tilt the panel.
 * - Looking steeply up or down (e.g. lying on your back looking at the ceiling), `+Y` smoothly
 *   blends toward the head's own up vector so there is no zenith singularity and the panel stays
 *   right-side-up relative to the viewer's head.
 */
export function computeGazeFrameQuaternion(
  headQuat: THREE.Quaternion,
  options?: {
    /** `|forward.y|` below which world-up is used purely (default 0.35 ≈ 20°). */
    blendStart?: number;
    /** `|forward.y|` above which head-up is used purely (default 0.75 ≈ 49°). */
    blendEnd?: number;
    /** If true, flatten `forward` onto XZ when `|forward.y| < flattenBelow` (default false). */
    flattenBelow?: number;
  },
): THREE.Quaternion {
  const blendStart = options?.blendStart ?? 0.35;
  const blendEnd = options?.blendEnd ?? 0.75;
  const flattenBelow = options?.flattenBelow ?? 0;

  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(headQuat).normalize();
  const headUp = new THREE.Vector3(0, 1, 0).applyQuaternion(headQuat).normalize();
  const steepness = Math.abs(forward.y);

  if (flattenBelow > 0 && steepness < flattenBelow) {
    forward.y = 0;
    if (forward.lengthSq() < 1e-6) forward.set(0, 0, -1);
    else forward.normalize();
  }

  const t = blendEnd > blendStart
    ? Math.max(0, Math.min(1, (steepness - blendStart) / (blendEnd - blendStart)))
    : (steepness >= blendStart ? 1 : 0);

  // Blend world up -> head up (flip worldUp check only if head is upside-down, rare).
  const desiredUp = WORLD_UP.clone().lerp(headUp, t);
  // Project desiredUp perpendicular to forward.
  desiredUp.addScaledVector(forward, -desiredUp.dot(forward));
  if (desiredUp.lengthSq() < 1e-6) {
    desiredUp.copy(headUp).addScaledVector(forward, -headUp.dot(forward));
  }
  if (desiredUp.lengthSq() < 1e-6) {
    desiredUp.set(0, 0, -1);
  }
  desiredUp.normalize();

  // Panel local axes: +Z faces the viewer (-forward), +Y is desiredUp, +X = +Y × +Z.
  const zAxis = forward.clone().negate();
  const xAxis = new THREE.Vector3().crossVectors(desiredUp, zAxis).normalize();
  const yAxis = new THREE.Vector3().crossVectors(zAxis, xAxis).normalize();

  const basis = new THREE.Matrix4().makeBasis(xAxis, yAxis, zAxis);
  return new THREE.Quaternion().setFromRotationMatrix(basis);
}

/**
 * Places a floating panel (e.g. Settings) in front of the user's 3D gaze at `distance` metres
 * (with `drop` along the panel's local up axis, typically `-0.05`).
 */
export function placeInFrontOfGaze(
  headPos: THREE.Vector3,
  headQuat: THREE.Quaternion,
  distance: number,
  drop: number,
  outPosition: THREE.Vector3,
  outQuaternion: THREE.Quaternion,
): void {
  const quat = computeGazeFrameQuaternion(headQuat);
  outQuaternion.copy(quat);
  const offset = new THREE.Vector3(0, drop, -distance).applyQuaternion(quat);
  outPosition.copy(headPos).add(offset);
}
