/**
 * Where a world's origin sits in the OpenVR room, and how it moves.
 *
 * A world is anything that has its own coordinate system the room is placed in (a VRChat
 * instance through the VRChat mod, for example). PetPlay only sees the result: a rigid
 * transform with uniform scale from right-handed world space (`worldRH`) into OpenVR
 * `Standing`, sent to webxr as `WORLDORIGIN` together with an optional motion model.
 *
 * Conventions:
 * - `worldRH` is right-handed: +X right, +Y up, -Z forward, +yaw counter-clockwise from above.
 *   A provider whose world is left-handed (Unity) mirrors Z before it gets here.
 * - OpenVR Standing space is right-handed with the same axes.
 * - The transform is `p_standing = scale * R_y(yawRad) * p_worldRH + translation`, where
 *   `R_y(θ)` is the standard right-handed rotation about +Y:
 *     `[ cos θ,  0, sin θ ]`
 *     `[   0,    1,   0   ]`
 *     `[-sin θ,  0, cos θ ]`
 */

import { leftMultiplyRows } from "./playspaceFrame.ts";

export type Vec3 = [number, number, number];

export type Matrix34Tuple = [
  [number, number, number, number],
  [number, number, number, number],
  [number, number, number, number],
];

export interface WorldToStandingTransform {
  /** Right-handed yaw from `worldRH` into OpenVR `Standing`, in radians. */
  yawRad: number;
  /** Uniform scale from `worldRH` into `Standing`. */
  scale: number;
  /** Position of the world origin `(0, 0, 0)` in OpenVR `Standing` metres. */
  translation: Vec3;
}

/** Pose of a shared display in right-handed world space (`worldRH`). */
export type SharedDisplayWorldPose = {
  position: Vec3;
  rotation: Vec3;
  scale: Vec3;
  updatedAt: number;
};

/** Wraps an angle in radians to `(-pi, pi]`. */
export function normalizeAngleRad(angle: number): number {
  let a = (angle + Math.PI) % (2 * Math.PI);
  if (a <= 0) a += 2 * Math.PI;
  return a - Math.PI;
}

/** Shortest signed angular difference `normalizeAngleRad(to - from)` in `(-pi, pi]`. */
export function angleDiffRad(to: number, from: number): number {
  return normalizeAngleRad(to - from);
}

/**
 * Extracts right-handed yaw (radians, CCW around +Y from -Z forward) from an OpenVR HMD matrix.
 * At identity (facing -Z), returns `0`. Turning 90° left (facing -X) returns `+pi/2`.
 */
export function hmdYawRightHandedRad(hmdMatrix: Matrix34Tuple): number {
  return Math.atan2(hmdMatrix[0][2], hmdMatrix[2][2]);
}

/** Rotates a 3D point around +Y by `yawRad` (right-handed). */
export function rotateYawRH(p: Vec3, yawRad: number): Vec3 {
  const c = Math.cos(yawRad);
  const s = Math.sin(yawRad);
  return [
    c * p[0] + s * p[2],
    p[1],
    -s * p[0] + c * p[2],
  ];
}

/** Maps a right-handed world point into OpenVR Standing space. */
export function worldRHPointToStanding(
  transform: WorldToStandingTransform,
  worldRH: Vec3,
): Vec3 {
  const r = rotateYawRH(worldRH, transform.yawRad);
  const s = transform.scale;
  return [
    s * r[0] + transform.translation[0],
    s * r[1] + transform.translation[1],
    s * r[2] + transform.translation[2],
  ];
}

/** Maps an OpenVR Standing point into right-handed world space. */
export function standingPointToWorldRH(
  transform: WorldToStandingTransform,
  standing: Vec3,
): Vec3 {
  const invScale = 1 / transform.scale;
  const shifted: Vec3 = [
    (standing[0] - transform.translation[0]) * invScale,
    (standing[1] - transform.translation[1]) * invScale,
    (standing[2] - transform.translation[2]) * invScale,
  ];
  return rotateYawRH(shifted, -transform.yawRad);
}

/** Converts a `WorldToStandingTransform` into an OpenVR row-major 3x4 matrix. */
export function transformToHmdMatrix34(transform: WorldToStandingTransform): Matrix34Tuple {
  const c = Math.cos(transform.yawRad) * transform.scale;
  const s = Math.sin(transform.yawRad) * transform.scale;
  return [
    [c, 0, s, transform.translation[0]],
    [0, transform.scale, 0, transform.translation[1]],
    [-s, 0, c, transform.translation[2]],
  ];
}

/**
 * What webxr needs to evaluate the world -> Standing transform at its own frame times: the
 * tracked root moves at `rootVelocityRH` in world space and the playspace turns at `yawRate`,
 * while the root stays over the Standing floor point `pivot`.
 * `c(t) = pivot - scale * R_y(yaw + yawRate*dt) * (rootRH + rootVelocityRH*dt)`.
 */
export interface WorldOriginMotion {
  /** Epoch ms the model is evaluated from. */
  t: number;
  yawRad: number;
  /** Playspace yaw rate (rad/s, right-handed, same sign as `yawRad`). */
  yawRate: number;
  scale: number;
  /** Standing point the root maps to at `t` (floor under the HMD). */
  pivot: Vec3;
  rootRH: Vec3;
  rootVelocityRH: Vec3;
}

/** `SETWORLDORIGIN`, from `webxr` to the renderer; null `standing` means room space. */
export type RendererWorldOrigin = {
  standing: Matrix34Tuple | null;
  motion: WorldOriginMotion | null;
  /**
   * `playspaceFrame.standingToPetplay` in `webxr`, the one worker that follows playspace drags. The
   * renderer's own frame only knows the anchor.
   */
  standingToPetplay: number[];
};

/** Where the world's origin is in PetPlay's frame at `tMs` (row-major), or null without one. */
export function rendererWorldOriginAt(
  origin: RendererWorldOrigin | null,
  tMs: number,
): Matrix34Tuple | null {
  if (!origin?.standing) return null;
  const rows = origin.motion
    ? transformToHmdMatrix34(evaluateWorldOriginMotion(origin.motion, tMs))
    : origin.standing.map((row) => [...row]) as Matrix34Tuple;
  leftMultiplyRows(origin.standingToPetplay, rows);
  return rows;
}

/** The transform `motion` gives at `tMs`, extrapolating at most `maxAheadMs` past `motion.t`. */
export function evaluateWorldOriginMotion(
  motion: WorldOriginMotion,
  tMs: number,
  maxAheadMs = 50,
): WorldToStandingTransform {
  const dt = Math.min(Math.max(0, tMs - motion.t), maxAheadMs) / 1000;
  const yawRad = motion.yawRad + motion.yawRate * dt;
  const root: Vec3 = [
    motion.rootRH[0] + motion.rootVelocityRH[0] * dt,
    motion.rootRH[1] + motion.rootVelocityRH[1] * dt,
    motion.rootRH[2] + motion.rootVelocityRH[2] * dt,
  ];
  const r = rotateYawRH(root, yawRad);
  return {
    yawRad,
    scale: motion.scale,
    translation: [
      motion.pivot[0] - motion.scale * r[0],
      motion.pivot[1] - motion.scale * r[1],
      motion.pivot[2] - motion.scale * r[2],
    ],
  };
}
