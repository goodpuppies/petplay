/**
 * Cursor smoothing (`cursorSmoothing`, `cursorSmoothingMode`) of the laser's ray, stepped once per
 * displayed frame where the picture is presented. The native panels place their pointer quads by it
 * (`nativeOverlayPanels.ts`); {@link ScenePointerSmoother} does the same for lasers drawn in the
 * scene (OpenXR, and SteamVR's projection mode).
 */
import * as THREE from "three";
import {
  type CursorSmoothingMode,
  ONE_EURO_DERIVATIVE_CUTOFF_HZ,
  ONE_EURO_MAX_STEERING_TAN,
  oneEuroAlpha,
  oneEuroParams,
  stepOneEuroAxis,
} from "./cursorSmoothing.ts";
import type { Anchored } from "./overlayRenderTracking.ts";
import { classifyGeometryShape, type PetplayRenderProps } from "./renderProps.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";

export const DEFAULT_CURSOR_SMOOTHING = 0.4;
/** A pause this long (tracking lost, laser hidden) starts the filter afresh. */
const RESTART_AFTER_MS = 100;

export type PointerRay = { origin: THREE.Vector3; dir: THREE.Vector3 };
type Bounds = Parameters<typeof classifyGeometryShape>[0];

export function cursorSmoothingAmount(amount: number | undefined): number {
  return Math.max(0, Math.min(1, Number.isFinite(amount) ? amount! : DEFAULT_CURSOR_SMOOTHING));
}

/** The time constant in seconds of an `ema` amount (`0` = off). */
function emaTauSeconds(amount: number): number {
  return 0.12 * amount * amount;
}

const centerMatrix = new THREE.Matrix4();

/** The ray a pointer mesh (beam or dot) was placed along, from its world matrix. */
export function pointerRayOf(
  bounds: Bounds,
  worldMatrix: ArrayLike<number>,
  cursorDistance: number | undefined,
): PointerRay | null {
  const shape = classifyGeometryShape(bounds, worldMatrix);
  const [x, y, z] = [8, 9, 10].map((i) => Number(worldMatrix[i])) as [number, number, number];
  const length = Math.hypot(x, y, z);
  if (!shape || length <= 1e-12) return null;
  const distance = shape.shape === "beam"
    ? length * shape.extent[2]
    : cursorDistance != null && Number.isFinite(cursorDistance) && cursorDistance > 0
    ? cursorDistance
    : null;
  if (distance == null) return null;
  const dir = new THREE.Vector3(-x / length, -y / length, -z / length);
  const origin = new THREE.Vector3(...shape.center)
    .applyMatrix4(centerMatrix.fromArray(worldMatrix as number[]))
    .addScaledVector(dir, -distance);
  return { origin, dir };
}

type Entry = PointerRay & {
  originVel: THREE.Vector3;
  dirVel: THREE.Vector3;
  mode: CursorSmoothingMode;
  lastMs: number;
  frameId: number;
};

function stepOneEuro(entry: Entry, raw: PointerRay, amount: number, dtS: number): void {
  const { minCutoffHz, beta } = oneEuroParams(amount);
  const dAlpha = oneEuroAlpha(ONE_EURO_DERIVATIVE_CUTOFF_HZ, dtS);
  for (
    const [target, pos, vel] of [
      [raw.origin, entry.origin, entry.originVel],
      [raw.dir, entry.dir, entry.dirVel],
    ] as const
  ) {
    for (const axis of ["x", "y", "z"] as const) {
      const next = stepOneEuroAxis(
        target[axis], pos[axis], vel[axis], minCutoffHz, beta, dAlpha, dtS,
      );
      pos[axis] = next.pos;
      vel[axis] = next.vel;
    }
  }
  entry.dir.normalize();
  // Angular steering clamp (XSO LimitSteering): caps lag to ~0.43 deg on flicks.
  const dot = entry.dir.dot(raw.dir);
  if (dot <= 0) {
    entry.dir.copy(raw.dir);
    entry.dirVel.set(0, 0, 0);
    return;
  }
  const off = entry.dir.clone().addScaledVector(raw.dir, -dot);
  const offLength = off.length();
  if (offLength > dot * ONE_EURO_MAX_STEERING_TAN && offLength > 1e-9) {
    entry.dir.copy(raw.dir).addScaledVector(off, ONE_EURO_MAX_STEERING_TAN / offLength).normalize();
  }
}

export class PointerRaySmoother {
  private readonly entries = new Map<string, Entry>();

  /** The smoothed ray for `key`; steps once per `frameId`, however many meshes share the ray. */
  step(
    key: string,
    raw: PointerRay,
    amount: number,
    mode: CursorSmoothingMode,
    nowMs: number,
    frameId: number,
  ): PointerRay {
    const entry = this.entries.get(key);
    if (
      !entry || amount <= 0 || entry.mode !== mode || nowMs - entry.lastMs > RESTART_AFTER_MS
    ) {
      const fresh: Entry = {
        origin: raw.origin.clone(),
        dir: raw.dir.clone(),
        originVel: new THREE.Vector3(),
        dirVel: new THREE.Vector3(),
        mode,
        lastMs: nowMs,
        frameId,
      };
      this.entries.set(key, fresh);
      return fresh;
    }
    if (entry.frameId === frameId) return entry;
    const dtS = Math.max(0, Math.min(0.1, (nowMs - entry.lastMs) / 1000));
    if (mode === "one-euro") {
      if (dtS > 0) stepOneEuro(entry, raw, amount, dtS);
    } else {
      const alpha = 1 - Math.exp(-dtS / emaTauSeconds(amount));
      entry.origin.lerp(raw.origin, alpha);
      entry.dir.lerp(raw.dir, alpha).normalize();
    }
    entry.lastMs = nowMs;
    entry.frameId = frameId;
    return entry;
  }

  clear(): void {
    this.entries.clear();
  }
}

/** Distance along `ray` to the plane `[px, py, pz, nx, ny, nz]`, if it is in front. */
function planeDistance(ray: PointerRay, plane: readonly number[]): number | null {
  const [px, py, pz, nx, ny, nz] = plane as [number, number, number, number, number, number];
  const facing = ray.dir.x * nx + ray.dir.y * ny + ray.dir.z * nz;
  if (Math.abs(facing) < 1e-4) return null;
  const t = ((px - ray.origin.x) * nx + (py - ray.origin.y) * ny + (pz - ray.origin.z) * nz) /
    facing;
  return Number.isFinite(t) && t > 0.005 && t < 50 ? t : null;
}

type Matrix = Float32Array | Float64Array | number[];
/** Two dot radii (`petplayXrController.tsx`): clear of it from most angles. */
const DOT_CLEARANCE_PER_METRE = 0.01;
const DOT_CLEARANCE_MIN = 0.006;

const turn = new THREE.Quaternion();
const placed = new THREE.Matrix4();
const moved = new THREE.Matrix4();

/** Longer or shorter from the hand: the mesh's own axis scales, and its middle with it. */
function scaleBeam(matrix: Matrix, { x, y, z }: THREE.Vector3, scale: number): void {
  for (const i of [8, 9, 10]) matrix[i]! *= scale;
  matrix[12] = x + (matrix[12]! - x) * scale;
  matrix[13] = y + (matrix[13]! - y) * scale;
  matrix[14] = z + (matrix[14]! - z) * scale;
}

/** Ends a beam this far before its surface, so that it does not cover the dot there. */
function clearDot(matrix: Matrix, ray: PointerRay, plane: readonly number[]): void {
  const distance = planeDistance(ray, plane);
  if (distance == null) return;
  const gap = Math.max(DOT_CLEARANCE_MIN, DOT_CLEARANCE_PER_METRE * distance);
  if (gap < distance) scaleBeam(matrix, ray.origin, 1 - gap / distance);
}

/** Moves a pointer mesh from its raw ray onto the smoothed one, keeping its end on the surface. */
export function movePointerToRay(
  worldMatrix: Matrix,
  isBeam: boolean,
  raw: PointerRay,
  smoothed: PointerRay,
  cursorPlane?: readonly number[],
): void {
  moved.makeRotationFromQuaternion(turn.setFromUnitVectors(raw.dir, smoothed.dir));
  const origin = raw.origin.clone().applyMatrix4(moved);
  moved.setPosition(smoothed.origin.clone().sub(origin));
  const e = moved.multiply(placed.fromArray(worldMatrix as number[])).elements;
  // How far the mesh reaches now, which is not the plane's distance once the ray or the surface
  // has moved since it was placed.
  const before = Math.hypot(
    worldMatrix[12]! - raw.origin.x,
    worldMatrix[13]! - raw.origin.y,
    worldMatrix[14]! - raw.origin.z,
  ) * (isBeam ? 2 : 1);
  const after = cursorPlane && planeDistance(smoothed, cursorPlane);
  if (before && after) {
    if (isBeam) {
      scaleBeam(e, smoothed.origin, after / before);
    } else {
      e[12]! += smoothed.dir.x * (after - before);
      e[13]! += smoothed.dir.y * (after - before);
      e[14]! += smoothed.dir.z * (after - before);
    }
  }
  for (let i = 0; i < 16; i++) worldMatrix[i] = e[i]!;
}

/** The dot sits this far off its surface, so the two never flicker through each other. */
const DOT_LIFT_METRES = 0.002;
const WORLD_UP = new THREE.Vector3(0, 1, 0);
const WORLD_RIGHT = new THREE.Vector3(1, 0, 0);

/** Lays a dot flat on the surface the ray meets, upright however the wrist turns. */
function layDotOnPlane(
  worldMatrix: Matrix,
  ray: PointerRay,
  plane: readonly number[],
): void {
  const distance = planeDistance(ray, plane);
  if (distance == null) return;
  const size = Math.hypot(worldMatrix[0]!, worldMatrix[1]!, worldMatrix[2]!);
  const normal = new THREE.Vector3(plane[3], plane[4], plane[5]).normalize();
  if (normal.dot(ray.dir) > 0) normal.negate();
  const x = new THREE.Vector3()
    .crossVectors(Math.abs(normal.y) < 0.99 ? WORLD_UP : WORLD_RIGHT, normal).normalize();
  const y = new THREE.Vector3().crossVectors(normal, x);
  const center = ray.origin.clone().addScaledVector(ray.dir, distance)
    .addScaledVector(normal, DOT_LIFT_METRES);
  const e = placed.makeBasis(x, y, normal).scale(new THREE.Vector3(size, size, size))
    .setPosition(center).elements;
  for (let i = 0; i < 16; i++) worldMatrix[i] = e[i]!;
}

/** Where dots on desktop pictures touch them, for the renderer to paint them there. */
export function desktopCursorPoints(
  instances: readonly { worldMatrix: ArrayLike<number>; renderProps?: unknown }[],
): [number, number, number][] {
  const points: [number, number, number][] = [];
  for (const { worldMatrix: m, renderProps } of instances) {
    const props = renderProps as PetplayRenderProps | undefined;
    if (!props?.cursorOnDesktop || !props.cursorPlane) continue;
    // From the dot itself, which may be smoothed, straight down onto the surface.
    const [px, py, pz, nx, ny, nz] = props.cursorPlane;
    const off = (m[12]! - px) * nx + (m[13]! - py) * ny + (m[14]! - pz) * nz;
    points.push([m[12]! - off * nx, m[13]! - off * ny, m[14]! - off * nz]);
  }
  return points;
}

/** Smooths the lasers and cursor dots of a payload that a renderer draws in the scene. */
export class ScenePointerSmoother {
  private readonly rays = new PointerRaySmoother();
  private readonly bounds = new Map<number, Bounds>();
  private epoch: unknown = undefined;

  /** After the anchors are resolved. `nowMs` must advance as the displayed frames do. */
  apply(payload: WebXRRaythreeRenderPayload, nowMs: number, frameId: number): void {
    if (payload.delivery?.epoch !== this.epoch) {
      this.bounds.clear();
      this.epoch = payload.delivery?.epoch;
    }
    for (const geometry of payload.leftEye.assets.geometries) {
      if (geometry.bounds) this.bounds.set(geometry.id, geometry.bounds);
    }
    const eyes = payload.rightEye === payload.leftEye
      ? [payload.leftEye]
      : [payload.leftEye, payload.rightEye];
    for (const eye of eyes) {
      for (const instance of eye.frame.instances) {
        const props = instance.renderProps as PetplayRenderProps | undefined;
        const space = (instance as Anchored).renderAnchor?.space;
        if (props?.overlayRole !== "pointer" || space == null) continue;
        const amount = cursorSmoothingAmount(props.cursorSmoothing);
        const bounds = this.bounds.get(instance.geometryId);
        if (!bounds) continue;
        const matrix = instance.worldMatrix;
        const raw = pointerRayOf(bounds, matrix, props.cursorDistance);
        if (!raw) continue;
        const mode = props.cursorSmoothingMode ?? "ema";
        const smoothed = this.rays.step(space, raw, amount, mode, nowMs, frameId);
        const isBeam = classifyGeometryShape(bounds, matrix)?.shape === "beam";
        if (amount > 0 || props.cursorPlane) movePointerToRay(matrix, isBeam, raw, smoothed, props.cursorPlane);
        if (!props.cursorPlane) continue;
        if (isBeam) clearDot(matrix, smoothed, props.cursorPlane);
        else layDotOnPlane(matrix, smoothed, props.cursorPlane);
      }
    }
  }
}
