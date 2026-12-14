/**
 * Native SteamVR quad layer for flat UI panels (`overlayPresentMode: "native"`).
 *
 * Built cleanly on `ui.surfaces` (stable `surfaceId`, monotonic `contentRevision`, unified
 * `depthPanelIndex`, `nativeOverlay`/`dynamicOverlay` from `<PetplayElement>`):
 * - Never strips a UI panel from the eye image until its SteamVR quad is live and ready.
 * - Runs AFTER panorama submission so panel redraws never add latency to the panorama.
 * - Caps panel redraws per frame so large windows (Settings) do not hitch the render loop.
 */
import * as THREE from "three";
import { spring, type Spring } from "math/time";
import {
  type NativeOverlayTextureBounds,
  type NativeOverlayTextureInput,
  OpenVrNativeOverlays,
} from "./openVrNativeOverlays.ts";
import {
  textureBoundsForDirectXCrop,
  textureBoundsForTopDownCrop,
  withOverlayFlipY,
} from "./overlayTextureFlip.ts";
import type { DmabufBankPool } from "./overlayPresenterNative.ts";
import {
  type Anchored,
  followKey,
  type RenderAnchor,
  type RenderAnchorSpace,
} from "./overlayRenderTracking.ts";
import { classifyGeometryShape, type PetplayRenderProps } from "./renderProps.ts";
import {
  type CursorSmoothingMode,
  ONE_EURO_DERIVATIVE_CUTOFF_HZ,
  ONE_EURO_MAX_STEERING_TAN,
  oneEuroAlpha,
  oneEuroParams,
  stepOneEuroAxis,
} from "./cursorSmoothing.ts";
import type { WebXROverlayRaylib } from "./webxrOverlayRaylib.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";
import type {
  WebXRRaythreeUiPanelSnapshot,
  WebXRRaythreeUiSnapshot,
  WebXRRaythreeUiSurfaceSnapshot,
} from "./webxrRaythreeUi.ts";

export type NativeOverlayDevice = {
  index: number;
  pose: ArrayLike<number>;
  /**
   * Optional static column-major 4×4 transform from `anchor.space` into raw tracked-device space
   * (e.g. controller tip / grip offset). When present (or omitted for identity spaces like `head`),
   * `nativePanelAttachment` composes `anchorToDevice * anchor.localMatrix` directly without
   * inverting the moving `pose`, keeping device-relative transforms bit-stable across frames.
   */
  anchorToDevice?: ArrayLike<number>;
  /** The device's current unpredicted pose: what a smoothed carry is smoothed from. */
  unpredictedPose?: ArrayLike<number>;
  /**
   * The device's pose predicted to the photons of the frame presented now (no pipelining
   * frames): what an unsmoothed laser cursor follows, so it stays on the controller.
   */
  presentPose?: ArrayLike<number>;
};

export type NativePanelCamera = {
  viewMatrix: Float32Array;
  projectionMatrix: Float32Array;
  textureWidth: number;
  textureHeight: number;
  pose: Float32Array;
  widthMeters: number;
  heightMeters: number;
  texelAspect: number;
};

const PANEL_DEPTH_RANGE = 10;
/** Small margin around a root's rectangle so hover lift / focus rings at the edge don't clip. */
const PANEL_OVERFLOW_MARGIN = 1.04;
const MAX_PANEL_REDRAWS_PER_FRAME = 3;
/** Acceptable off-plane parallax error (metres) before redrawing a fixed stereo box quad. */
const STEREO_STALE_TOLERANCE = 0.0003;
const STEREO_TEXELS_PER_METER = 1500;
// Thin hand joints need more sampling than wireframe boxes, especially at arm's length.
const DYNAMIC_STEREO_TEXELS_PER_METER = 6000;
const DYNAMIC_STEREO_MIN_SIZE = 512;
const DYNAMIC_STEREO_MAX_SIZE = 1536;

export type NativeStereoBoxQuad = {
  pose: Float32Array;
  width: number;
  height: number;
  left: { viewMatrix: Float32Array; projectionMatrix: Float32Array };
  right: { viewMatrix: Float32Array; projectionMatrix: Float32Array };
  redrawAfter: number;
};

const eyeOrigin = new THREE.Vector3();
const eyeToCenter = new THREE.Vector3();
const boxX = new THREE.Vector3();
const boxY = new THREE.Vector3();
const boxZ = new THREE.Vector3();
const boxCenter = new THREE.Vector3();
const boxFace = new THREE.Vector3();
const boxEye = new THREE.Vector3();
const boxCorner = new THREE.Vector3();
const boxSwap = new THREE.Vector3();

function throughQuad(
  eye: ArrayLike<number>,
  center: THREE.Vector3,
  right: THREE.Vector3,
  up: THREE.Vector3,
  normal: THREE.Vector3,
  halfWidth: number,
  halfHeight: number,
  front: number,
  back: number,
): { viewMatrix: Float32Array; projectionMatrix: Float32Array } | null {
  eyeOrigin.set(Number(eye[0]), Number(eye[1]), Number(eye[2]));
  eyeToCenter.subVectors(center, eyeOrigin);
  const x = eyeToCenter.dot(right);
  const y = eyeToCenter.dot(up);
  const planeDistance = -eyeToCenter.dot(normal);
  if (!(planeDistance > 1e-3)) return null;
  const near = Math.max(0.01, planeDistance - front);
  const far = planeDistance + back + 0.01;
  const k = near / planeDistance;
  const projectionMatrix = new Float32Array(16);
  cameraScratch.makePerspective(
    (x - halfWidth) * k,
    (x + halfWidth) * k,
    (y + halfHeight) * k,
    (y - halfHeight) * k,
    near,
    far,
  ).toArray(projectionMatrix);
  const viewMatrix = new Float32Array(16);
  cameraScratch.makeBasis(right, up, normal).setPosition(eyeOrigin).invert().toArray(viewMatrix);
  return { viewMatrix, projectionMatrix };
}

/**
 * Stereo quad lying in the nearer face of a 1-mesh box (e.g. `GrabBoxFrame`), derived directly
 * from `GeometryAsset.bounds.min/max` and `worldMatrix`. Returns `null` when an eye is too close
 * or viewing edge-on (so the caller leaves it in the eye image instead of clipping).
 */
export function nativeStereoBoxQuad(
  worldMatrix: ArrayLike<number>,
  bounds: { min?: readonly [number, number, number]; max?: readonly [number, number, number] },
  head: ArrayLike<number>,
  leftEye: ArrayLike<number>,
  rightEye: ArrayLike<number>,
): NativeStereoBoxQuad | null {
  if (!bounds.min || !bounds.max) return null;
  const localHx = (bounds.max[0] - bounds.min[0]) * 0.5;
  const localHy = (bounds.max[1] - bounds.min[1]) * 0.5;
  const localHz = (bounds.max[2] - bounds.min[2]) * 0.5;
  const cx = (bounds.min[0] + bounds.max[0]) * 0.5;
  const cy = (bounds.min[1] + bounds.max[1]) * 0.5;
  const cz = (bounds.min[2] + bounds.max[2]) * 0.5;

  const m = worldMatrix;
  boxX.set(Number(m[0]), Number(m[1]), Number(m[2]));
  boxY.set(Number(m[4]), Number(m[5]), Number(m[6]));
  boxZ.set(Number(m[8]), Number(m[9]), Number(m[10]));
  let halfWidth = boxX.length() * localHx;
  let halfHeight = boxY.length() * localHy;
  let halfDepth = boxZ.length() * localHz;
  if (!(halfWidth > 1e-6) || !(halfHeight > 1e-6) || !(halfDepth > 1e-6)) return null;

  boxCenter.set(
    Number(m[12]) + Number(m[0]) * cx + Number(m[4]) * cy + Number(m[8]) * cz,
    Number(m[13]) + Number(m[1]) * cx + Number(m[5]) * cy + Number(m[9]) * cz,
    Number(m[14]) + Number(m[2]) * cx + Number(m[6]) * cy + Number(m[10]) * cz,
  );
  boxX.normalize();
  boxY.addScaledVector(boxX, -boxY.dot(boxX)).normalize();
  boxZ.crossVectors(boxX, boxY);

  boxEye.set(Number(head[0]), Number(head[1]), Number(head[2])).sub(boxCenter);
  // The quad lies in the face that looks largest from the eye (its area × how squarely it faces
  // the eye). Always using local z made
  // a long thin box (a laser's handle in edit mode, z along the beam) draw on its tiny end cap,
  // and give up whenever it was seen from the side or above: it fell back to the eye image,
  // behind every panel quad. A cyclic swap of the axes keeps the basis right-handed.
  const ax = Math.abs(boxEye.dot(boxX)) * halfHeight * halfDepth;
  const ay = Math.abs(boxEye.dot(boxY)) * halfWidth * halfDepth;
  const az = Math.abs(boxEye.dot(boxZ)) * halfWidth * halfHeight;
  if (ax > ay && ax > az) {
    // depth x: (y, z, x)
    boxSwap.copy(boxX);
    boxX.copy(boxY);
    boxY.copy(boxZ);
    boxZ.copy(boxSwap);
    [halfWidth, halfHeight, halfDepth] = [halfHeight, halfDepth, halfWidth];
  } else if (ay > az) {
    // depth y: (z, x, y)
    boxSwap.copy(boxY);
    boxY.copy(boxX);
    boxX.copy(boxZ);
    boxZ.copy(boxSwap);
    [halfWidth, halfHeight, halfDepth] = [halfDepth, halfWidth, halfHeight];
  }
  const side = boxEye.dot(boxZ) >= 0 ? 1 : -1;
  boxX.multiplyScalar(side);
  boxZ.multiplyScalar(side);
  boxFace.copy(boxCenter).addScaledVector(boxZ, halfDepth);

  // The quad lies in the near face; the back edges project onto it displaced towards each eye.
  // Grow the quad to hold them rather than giving up: a box that falls back to the eye image is
  // drawn behind every panel quad, so off-axis outlines (beyond ~30°) used to vanish.
  const slideRoom = halfDepth;
  const depth = halfDepth * 2;
  let reachX = halfWidth + slideRoom;
  let reachY = halfHeight + slideRoom;
  let nearest = Infinity;
  for (const eye of [leftEye, rightEye]) {
    boxEye.set(Number(eye[0]), Number(eye[1]), Number(eye[2])).sub(boxFace);
    const distance = boxEye.dot(boxZ);
    if (!(distance > Math.max(0.08, depth))) return null;
    nearest = Math.min(nearest, distance);
    const ex = boxEye.dot(boxX);
    const ey = boxEye.dot(boxY);
    const slide = depth / (distance + depth);
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        boxCorner.set(sx * halfWidth, sy * halfHeight, 0);
        reachX = Math.max(reachX, Math.abs(boxCorner.x + (ex - boxCorner.x) * slide));
        reachY = Math.max(reachY, Math.abs(boxCorner.y + (ey - boxCorner.y) * slide));
      }
    }
  }
  // Grow in whole steps of the box's half depth, so head motion rarely resizes the texture.
  const step = Math.max(slideRoom, 0.005);
  const grow = (reach: number, half: number) =>
    half + slideRoom + Math.ceil(Math.max(0, reach - half - slideRoom) / step - 1e-6) * step;
  const edge = 0.02 * Math.max(halfWidth, halfHeight);
  const quadHalfWidth = grow(reachX, halfWidth) + edge;
  const quadHalfHeight = grow(reachY, halfHeight) + edge;
  // Near grazing the quad would balloon and lose all its texels: leave it to the eye image.
  if (quadHalfWidth > 2 * halfWidth + 0.1 || quadHalfHeight > 2 * halfHeight + 0.1) return null;
  const left = throughQuad(
    leftEye,
    boxFace,
    boxX,
    boxY,
    boxZ,
    quadHalfWidth,
    quadHalfHeight,
    0.01,
    depth,
  );
  const right = throughQuad(
    rightEye,
    boxFace,
    boxX,
    boxY,
    boxZ,
    quadHalfWidth,
    quadHalfHeight,
    0.01,
    depth,
  );
  if (!left || !right) return null;
  const pose = new Float32Array(16);
  cameraScratch.makeBasis(boxX, boxY, boxZ).setPosition(boxFace).toArray(pose);
  return {
    pose,
    width: quadHalfWidth * 2,
    height: quadHalfHeight * 2,
    left,
    right,
    redrawAfter: Math.max(0.002, STEREO_STALE_TOLERANCE * nearest / depth),
  };
}

/** View-facing stereo tile enclosing an articulated mesh group, with one overlay for the group. */
export function nativeStereoMeshGroupQuad(
  instances: readonly { geometryId: number; worldMatrix: ArrayLike<number> }[],
  geometryBounds: ReadonlyMap<number, { min?: readonly [number, number, number]; max?: readonly [number, number, number] }>,
  head: ArrayLike<number>,
  leftEye: ArrayLike<number>,
  rightEye: ArrayLike<number>,
): NativeStereoBoxQuad | null {
  const world = new THREE.Box3();
  const local = new THREE.Box3();
  const point = new THREE.Vector3();
  const matrix = new THREE.Matrix4();
  const visit = (consume: (p: THREE.Vector3) => void) => {
    for (const instance of instances) {
      const bounds = geometryBounds.get(instance.geometryId);
      if (!bounds?.min || !bounds.max) return false;
      matrix.fromArray(instance.worldMatrix);
      for (let i = 0; i < 8; i++) {
        point.set(bounds[i & 1 ? "max" : "min"]![0], bounds[i & 2 ? "max" : "min"]![1], bounds[i & 4 ? "max" : "min"]![2]);
        point.applyMatrix4(matrix);
        if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z)) return false;
        consume(point);
      }
    }
    return true;
  };
  if (!visit((p) => world.expandByPoint(p)) || world.isEmpty()) return null;
  const center = world.getCenter(new THREE.Vector3());
  const normal = new THREE.Vector3(Number(head[0]), Number(head[1]), Number(head[2])).sub(center);
  if (normal.lengthSq() < 1e-6) return null;
  normal.normalize();
  const right = new THREE.Vector3(0, 1, 0).cross(normal);
  if (right.lengthSq() < 1e-6) right.set(1, 0, 0).cross(normal);
  right.normalize();
  const up = normal.clone().cross(right).normalize();
  const basis = new THREE.Matrix4().makeBasis(right, up, normal).setPosition(center);
  const inverse = basis.clone().invert();
  if (!visit((p) => local.expandByPoint(p.applyMatrix4(inverse)))) return null;
  const mx = (local.min.x + local.max.x) * 0.5;
  const my = (local.min.y + local.max.y) * 0.5;
  const frontZ = local.max.z + 0.003;
  const face = center.clone().addScaledVector(right, mx).addScaledVector(up, my).addScaledVector(normal, frontZ);
  let halfWidth = 0.003, halfHeight = 0.003;
  const eyeLocal = new THREE.Vector3();
  for (const eye of [leftEye, rightEye]) {
    eyeLocal.fromArray(eye).applyMatrix4(inverse);
    const ex = eyeLocal.x - mx, ey = eyeLocal.y - my, distance = eyeLocal.z - frontZ;
    if (!(distance > 0.015)) return null;
    for (let i = 0; i < 8; i++) {
      const px = (i & 1 ? local.max.x : local.min.x) - mx;
      const py = (i & 2 ? local.max.y : local.min.y) - my;
      const pz = (i & 4 ? local.max.z : local.min.z) - frontZ;
      const k = distance / (distance - pz);
      halfWidth = Math.max(halfWidth, Math.abs(ex + (px - ex) * k));
      halfHeight = Math.max(halfHeight, Math.abs(ey + (py - ey) * k));
    }
  }
  halfWidth *= 1.04; halfHeight *= 1.04;
  const camera = (eye: ArrayLike<number>) => {
    const distance = new THREE.Vector3(Number(eye[0]), Number(eye[1]), Number(eye[2])).sub(face).dot(normal);
    // Include nearer UI depth stand-ins as well as every hand joint behind the tile plane.
    return throughQuad(eye, face, right, up, normal, halfWidth, halfHeight, distance, frontZ - local.min.z);
  };
  const left = camera(leftEye), rightCamera = camera(rightEye);
  if (!left || !rightCamera) return null;
  basis.setPosition(face);
  return { pose: new Float32Array(basis.elements), width: halfWidth * 2, height: halfHeight * 2, left, right: rightCamera, redrawAfter: 0 };
}

function stereoKeyOf(
  instance: WebXRRaythreeRenderPayload["leftEye"]["frame"]["instances"][number],
): string | null {
  const rp = instance.renderProps as PetplayRenderProps | undefined;
  if (rp?.overlayRole !== "stereo" || rp.nativeOverlay === false) return null;
  return `stereo.${rp.overlayKey ?? instance.nodeId}`;
}

function pointerKeyOf(
  instance: WebXRRaythreeRenderPayload["leftEye"]["frame"]["instances"][number],
): string | null {
  const rp = instance.renderProps as PetplayRenderProps | undefined;
  if (rp?.overlayRole !== "pointer" || rp.nativeOverlay === false) return null;
  return `pointer.${rp.overlayKey ?? instance.nodeId}`;
}

function displayKeyOf(
  instance: WebXRRaythreeRenderPayload["leftEye"]["frame"]["instances"][number],
): string | null {
  const rp = instance.renderProps as PetplayRenderProps | undefined;
  if (rp?.overlayRole !== "display" || rp.nativeOverlay === false) return null;
  return `display.${rp.overlayKey ?? instance.nodeId}`;
}

/** Instances stripped from the eye image once their native quads are live. */
function nativeInstanceKeyOf(
  instance: WebXRRaythreeRenderPayload["leftEye"]["frame"]["instances"][number],
): string | null {
  return stereoKeyOf(instance) ?? pointerKeyOf(instance);
}

/** Pointer quads sit above panels and desktops (0) and the panorama (1); the cursor above its beam. */
const POINTER_BEAM_SORT_ORDER = 2;
const POINTER_DOT_SORT_ORDER = 3;

/** Clearance off a hit plane along the surface normal so the cursor dot never z-fights or clips. */
const CURSOR_PLANE_OFFSET_METERS = 0.002;
const CURSOR_RADIUS_PER_METRE = 0.005;
const CURSOR_MIN_RADIUS = 0.003;
/**
 * Fraction of the dot texture's half-width occupied by the visible disc (leaving a generous
 * transparent margin so bilinear clamping at the quad edge never flattens or aliases the circle).
 */
const CURSOR_DOT_FILL_RATIO = 0.78;
const WORLD_UP = new THREE.Vector3(0, 1, 0);
const WORLD_RIGHT = new THREE.Vector3(1, 0, 0);
const DEFAULT_CURSOR_SMOOTHING = 0.4;

/** Maps `cursorSmoothing` setting (`0..1`) to an exponential time constant in seconds (`0` = off). */
function cursorSmoothingTauSeconds(amount: number | undefined): number {
  const s = Math.max(0, Math.min(1, Number.isFinite(amount) ? amount! : DEFAULT_CURSOR_SMOOTHING));
  return s <= 0 ? 0 : 0.12 * s * s;
}

export type NativePointerQuad = {
  kind: "beam" | "dot";
  /** Column-major rigid pose, +Z facing the viewer (or surface normal when plane-locked). */
  pose: Float32Array;
  width: number;
  height: number;
  /** True when the quad was placed directly on a target surface plane at fresh vsync ray hit. */
  planeLocked?: boolean;
};

/**
 * A pointer mesh as one quad. A beam (the laser: long along local Z) becomes a strip along its
 * axis, turned about that axis to face the head, as overlay lasers usually are. A flat mesh (the
 * cursor dot) becomes a quad in its own plane.
 *
 * When `cursorPlane` (`[px, py, pz, nx, ny, nz]`) and `rayOrigin` (fresh vsync controller ray
 * origin) are provided, the renderer re-intersects the fresh controller ray against the target
 * surface plane so the cursor sits flush on every flat surface and the beam meets it with zero
 * lag or depth-clipping on fast flicks.
 */
export function nativePointerQuad(
  worldMatrix: ArrayLike<number>,
  bounds: { min?: readonly [number, number, number]; max?: readonly [number, number, number] },
  head: readonly [number, number, number],
  cursorPlane?: readonly [number, number, number, number, number, number],
  cursorDistance?: number,
  smoothedRay?: { origin: THREE.Vector3; dir: THREE.Vector3 },
): NativePointerQuad | null {
  const shape = classifyGeometryShape(bounds, worldMatrix);
  if (!shape || (shape.shape !== "beam" && shape.shape !== "flat")) return null;
  const m = Array.from({ length: 16 }, (_, i) => Number(worldMatrix[i]));
  const col = (c: number) => new THREE.Vector3(m[c * 4]!, m[c * 4 + 1]!, m[c * 4 + 2]!);
  const center = new THREE.Vector3(...shape.center).applyMatrix4(
    new THREE.Matrix4().fromArray(m),
  );
  const [hx, hy, hz] = shape.extent;
  const pose = new THREE.Matrix4();

  // Optional exact ray-plane intersection using the fresh (or 120 Hz smoothed) ray pose.
  let planeHit: {
    origin: THREE.Vector3;
    dir: THREE.Vector3;
    point: THREE.Vector3;
    normal: THREE.Vector3;
    distance: number;
  } | null = null;
  if (cursorPlane != null) {
    let originVec: THREE.Vector3 | null = null;
    let rayDir: THREE.Vector3 | null = null;
    if (smoothedRay != null) {
      originVec = smoothedRay.origin.clone();
      rayDir = smoothedRay.dir.clone();
    } else {
      const zCol = col(2);
      const zLen = zCol.length();
      if (zLen > 1e-12) {
        rayDir = zCol.clone().divideScalar(zLen).negate(); // local -Z is forward along the ray
        const distFromOrigin = shape.shape === "beam"
          ? zLen * hz
          : (cursorDistance != null && Number.isFinite(cursorDistance) && cursorDistance > 0
            ? cursorDistance
            : null);
        if (distFromOrigin != null) {
          originVec = center.clone().addScaledVector(rayDir, -distFromOrigin);
        }
      }
    }
    if (originVec != null && rayDir != null) {
      const planeNormal = new THREE.Vector3(cursorPlane[3], cursorPlane[4], cursorPlane[5]);
      if (planeNormal.lengthSq() > 1e-12) {
        planeNormal.normalize();
        const planePoint = new THREE.Vector3(cursorPlane[0], cursorPlane[1], cursorPlane[2]);
        const denom = rayDir.dot(planeNormal);
        if (Math.abs(denom) > 1e-4) {
          const t = planePoint.sub(originVec).dot(planeNormal) / denom;
          if (Number.isFinite(t) && t > 0.005 && t < 50) {
            const hitPoint = originVec.clone().addScaledVector(rayDir, t);
            const toHead = new THREE.Vector3(...head).sub(hitPoint);
            if (planeNormal.dot(toHead) < 0) planeNormal.negate();
            planeHit = {
              origin: originVec,
              dir: rayDir,
              point: hitPoint,
              normal: planeNormal,
              distance: t,
            };
          }
        }
      }
    }
  }

  if (shape.shape === "beam") {
    const axis = col(2);
    let length = axis.length() * hz * 2;
    const width = Math.max(col(0).length() * hx, col(1).length() * hy) * 2;
    if (!(length > 0) || !(width > 0)) return null;
    axis.normalize();
    let beamCenter = center;
    if (planeHit != null) {
      axis.copy(planeHit.dir).negate();
      // Stop the faded beam tip cleanly outside the cursor dot rim so it never overlaps or cuts
      // into the dot.
      const dotRadius = Math.max(CURSOR_MIN_RADIUS, CURSOR_RADIUS_PER_METRE * planeHit.distance);
      const beamGap = Math.max(0.008, dotRadius * 1.8);
      length = Math.max(0.001, planeHit.distance - beamGap);
      beamCenter = planeHit.origin.clone().addScaledVector(planeHit.dir, length * 0.5);
    }
    const toHead = new THREE.Vector3(...head).sub(beamCenter);
    const normal = toHead.sub(axis.clone().multiplyScalar(toHead.dot(axis)));
    if (normal.lengthSq() < 1e-12) return null;
    normal.normalize();
    const up = new THREE.Vector3().crossVectors(normal, axis);
    pose.makeBasis(axis, up, normal).setPosition(beamCenter);
    return {
      kind: "beam",
      pose: new Float32Array(pose.elements),
      width: length,
      height: width,
      planeLocked: planeHit != null,
    };
  }

  const x = col(0), y = col(1);
  let width = x.length() * hx * 2, height = y.length() * hy * 2;
  if (!(width > 0) || !(height > 0)) return null;

  if (planeHit != null) {
    // Sit flush on the target surface plane (offset 2 mm along surface normal) so the cursor
    // reads like an in-surface composited dot and never clips at grazing angles or fast flicks.
    // Use a world-stable tangent basis so the circular dot texture never rotates as the wrist twists.
    const dotCenter = planeHit.point.addScaledVector(planeHit.normal, CURSOR_PLANE_OFFSET_METERS);
    const normal = planeHit.normal;
    const ref = Math.abs(normal.y) < 0.99 ? WORLD_UP : WORLD_RIGHT;
    const tangentX = new THREE.Vector3().crossVectors(ref, normal).normalize();
    const tangentY = new THREE.Vector3().crossVectors(normal, tangentX);
    pose.makeBasis(tangentX, tangentY, normal).setPosition(dotCenter);
    const visualDiameter = Math.max(CURSOR_MIN_RADIUS, CURSOR_RADIUS_PER_METRE * planeHit.distance) * 2;
    const size = visualDiameter / CURSOR_DOT_FILL_RATIO;
    return {
      kind: "dot",
      pose: new Float32Array(pose.elements),
      width: size,
      height: size,
      planeLocked: true,
    };
  }

  // Fallback without a hit plane: face the head with a world-stable non-rotating basis.
  const normal = new THREE.Vector3(...head).sub(center);
  if (normal.lengthSq() < 1e-12) normal.crossVectors(x, y);
  normal.normalize();
  const ref = Math.abs(normal.y) < 0.99 ? WORLD_UP : WORLD_RIGHT;
  const tangentX = new THREE.Vector3().crossVectors(ref, normal).normalize();
  const tangentY = new THREE.Vector3().crossVectors(normal, tangentX);
  pose.makeBasis(tangentX, tangentY, normal).setPosition(center);
  const size = Math.max(width, height) / CURSOR_DOT_FILL_RATIO;
  return { kind: "dot", pose: new Float32Array(pose.elements), width: size, height: size };
}

const cameraScratch = new THREE.Matrix4();
const axisX = new THREE.Vector3();
const axisY = new THREE.Vector3();
const axisZ = new THREE.Vector3();
const origin = new THREE.Vector3();
const attachDevice = new THREE.Matrix4();
const attachRelative = new THREE.Matrix4();
const attachX = new THREE.Vector3();
const attachY = new THREE.Vector3();
const attachZ = new THREE.Vector3();
const attachOrigin = new THREE.Vector3();

/** Quantize texture dimensions into steps (64 up to 2048, 128 above) to maximize target reuse. */
export function nativeTextureSize(texels: number, max = 4096): number {
  const step = texels > 2048 ? 128 : 64;
  return Math.min(max, Math.max(step, Math.ceil(texels / step - 1e-6) * step));
}

/**
 * Orthographic camera framing a uikit surface's rectangle (`[-0.5, 0.5]` in X/Y with a small
 * overflow margin). Returns `null` when the surface transform is degenerate.
 */
export function nativePanelCamera(
  surface: Pick<WebXRRaythreeUiSurfaceSnapshot, "worldMatrix" | "pixelWidth" | "pixelHeight">,
  texelsPerPixel = 2,
  maxTextureSize = 4096,
): NativePanelCamera | null {
  if (!(surface.pixelWidth > 0) || !(surface.pixelHeight > 0)) return null;
  const m = surface.worldMatrix;
  axisX.set(Number(m[0]), Number(m[1]), Number(m[2]));
  axisY.set(Number(m[4]), Number(m[5]), Number(m[6]));
  axisZ.crossVectors(axisX, axisY);
  const area = axisZ.length();
  if (!(area > 1e-12)) return null;
  axisZ.divideScalar(area);
  origin.set(Number(m[12]), Number(m[13]), Number(m[14]));

  cameraScratch.makeBasis(axisX, axisY, axisZ).setPosition(origin);
  const viewMatrix = new Float32Array(16);
  cameraScratch.invert().toArray(viewMatrix);

  const half = 0.5 * PANEL_OVERFLOW_MARGIN;
  const projectionMatrix = new Float32Array(16);
  cameraScratch.makeOrthographic(-half, half, half, -half, -PANEL_DEPTH_RANGE, PANEL_DEPTH_RANGE)
    .toArray(projectionMatrix);

  const widthMeters = axisX.length() * PANEL_OVERFLOW_MARGIN;
  const heightMeters = axisY.length() * PANEL_OVERFLOW_MARGIN;
  axisX.divideScalar(axisX.length());
  axisY.crossVectors(axisZ, axisX).normalize();
  const pose = new Float32Array(16);
  cameraScratch.makeBasis(axisX, axisY, axisZ).setPosition(origin).toArray(pose);

  const rawW = surface.pixelWidth * PANEL_OVERFLOW_MARGIN * texelsPerPixel;
  const rawH = surface.pixelHeight * PANEL_OVERFLOW_MARGIN * texelsPerPixel;
  const scale = Math.min(1, maxTextureSize / Math.max(rawW, rawH));
  const textureWidth = nativeTextureSize(rawW * scale, maxTextureSize);
  const textureHeight = nativeTextureSize(rawH * scale, maxTextureSize);
  const texelAspect = (widthMeters / textureWidth) / (heightMeters / textureHeight);

  return {
    viewMatrix,
    projectionMatrix,
    textureWidth,
    textureHeight,
    pose,
    widthMeters,
    heightMeters,
    texelAspect,
  };
}

const stereoPanelRight = new THREE.Vector3();
const stereoPanelUp = new THREE.Vector3();
const stereoPanelNormal = new THREE.Vector3();
const stereoPanelCenter = new THREE.Vector3();
const STEREO_PANEL_FRONT_METERS = 0.15;
const STEREO_PANEL_BACK_METERS = 0.25;
/** Max expected 3D UI Z excursion (metres) used to derive the eye-motion redraw tolerance. */
const STEREO_PANEL_DEPTH_METERS = 0.04;

/**
 * Computes off-axis left/right eye perspective cameras through a UI surface's quad plane so
 * 3D uikit elements (e.g. raised/depressing keycaps) render with true binocular stereo depth on
 * a side-by-side OpenVR quad. Returns `null` when either eye is behind or too close to the plane.
 */
export function nativePanelStereoEyes(
  camera: Pick<NativePanelCamera, "pose" | "widthMeters" | "heightMeters">,
  leftEye: ArrayLike<number>,
  rightEye: ArrayLike<number>,
): {
  left: { viewMatrix: Float32Array; projectionMatrix: Float32Array };
  right: { viewMatrix: Float32Array; projectionMatrix: Float32Array };
  redrawAfter: number;
} | null {
  const p = camera.pose;
  stereoPanelRight.set(p[0]!, p[1]!, p[2]!);
  stereoPanelUp.set(p[4]!, p[5]!, p[6]!);
  stereoPanelNormal.set(p[8]!, p[9]!, p[10]!);
  stereoPanelCenter.set(p[12]!, p[13]!, p[14]!);
  const halfW = camera.widthMeters * 0.5;
  const halfH = camera.heightMeters * 0.5;
  const left = throughQuad(
    leftEye,
    stereoPanelCenter,
    stereoPanelRight,
    stereoPanelUp,
    stereoPanelNormal,
    halfW,
    halfH,
    STEREO_PANEL_FRONT_METERS,
    STEREO_PANEL_BACK_METERS,
  );
  const right = throughQuad(
    rightEye,
    stereoPanelCenter,
    stereoPanelRight,
    stereoPanelUp,
    stereoPanelNormal,
    halfW,
    halfH,
    STEREO_PANEL_FRONT_METERS,
    STEREO_PANEL_BACK_METERS,
  );
  if (!left || !right) return null;
  const dl = Math.hypot(
    Number(leftEye[0]) - stereoPanelCenter.x,
    Number(leftEye[1]) - stereoPanelCenter.y,
    Number(leftEye[2]) - stereoPanelCenter.z,
  );
  const dr = Math.hypot(
    Number(rightEye[0]) - stereoPanelCenter.x,
    Number(rightEye[1]) - stereoPanelCenter.y,
    Number(rightEye[2]) - stereoPanelCenter.z,
  );
  const nearest = Math.max(0.05, Math.min(dl, dr));
  const redrawAfter = Math.max(
    0.003,
    STEREO_STALE_TOLERANCE * nearest / STEREO_PANEL_DEPTH_METERS,
  );
  return { left, right, redrawAfter };
}

/**
 * Compute device-relative attachment for a surface riding a single tracked device (head, hand,
 * one-handed grab). Returns `null` for world-placed, two-handed, or grab-frozen surfaces.
 *
 * Composes `anchorToDevice * rigid(anchor.localMatrix)` directly when possible so the resulting
 * device-relative transform never depends on the moving `device.pose` and stays bit-stable.
 */
export function nativePanelAttachment(
  anchor: RenderAnchor | undefined,
  pose: ArrayLike<number>,
  devices: Partial<Record<RenderAnchorSpace, NativeOverlayDevice>> | undefined,
  heldFollows?: { has(key: string): boolean },
): { index: number; relative: Float64Array } | null {
  if (!anchor || anchor.pair) return null;
  if (anchor.follow && heldFollows?.has(followKey(anchor.space))) return null;
  const device = devices?.[anchor.space];
  if (!device) return null;
  // A smoothed carry defaults to absolute placement (zero micro-jitter). When `relativeCarry` is
  // enabled, attach as `device⁻¹ × smoothed` so SteamVR's compositor keeps tracking through heavy
  // scene stalls. Active joystick push/pull stays absolute so missed worker packets never stall.
  if (anchor.smoothing) {
    return anchor.relativeCarry ? smoothedAttachment(device, pose) : null;
  }
  if (anchor.pushVelocity != null) return null;

  // Prefer direct device-local composition: strips root scale from `anchor.localMatrix` (same
  // orthonormal basis as `nativePanelCamera`), then applies static `anchorToDevice` if any.
  const lm = anchor.localMatrix;
  attachX.set(Number(lm[0]), Number(lm[1]), Number(lm[2]));
  attachY.set(Number(lm[4]), Number(lm[5]), Number(lm[6]));
  attachZ.crossVectors(attachX, attachY);
  const area = attachZ.length();
  if (area > 1e-12) {
    attachZ.divideScalar(area);
    attachX.normalize();
    attachY.crossVectors(attachZ, attachX).normalize();
    attachOrigin.set(Number(lm[12]), Number(lm[13]), Number(lm[14]));
    attachRelative.makeBasis(attachX, attachY, attachZ).setPosition(attachOrigin);
    if (device.anchorToDevice) {
      attachDevice.fromArray(device.anchorToDevice as number[]);
      attachRelative.premultiply(attachDevice);
    }
    return { index: device.index, relative: new Float64Array(attachRelative.elements) };
  }

  // Fallback for degenerate local matrices: derive from world poses.
  attachDevice.fromArray(device.pose as number[]);
  if (!(Math.abs(attachDevice.determinant()) > 1e-9)) return null;
  attachRelative.fromArray(pose as number[]).premultiply(attachDevice.invert());
  return { index: device.index, relative: new Float64Array(attachRelative.elements) };
}

/**
 * A smoothed carry attached relative to the device's predicted pose: SteamVR composes it with its
 * live pose at scanout so heavy-scene stalls keep tracking the hand instead of freezing in place.
 */
function smoothedAttachment(
  device: NativeOverlayDevice,
  pose: ArrayLike<number>,
): { index: number; relative: Float64Array } | null {
  attachDevice.fromArray(Array.from(device.pose, Number));
  if (!(Math.abs(attachDevice.determinant()) > 1e-9)) return null;
  attachRelative.fromArray(Array.from(pose, Number)).premultiply(attachDevice.invert());
  return { index: device.index, relative: new Float64Array(attachRelative.elements) };
}

const pointerWorld = new THREE.Matrix4();
const pointerPose = new THREE.Matrix4();

/**
 * Device attachment for a quad whose pose is not the mesh's own frame (a laser strip turned to
 * face the head): `pose` relative to the anchor is `anchorLocal · instanceWorld⁻¹ · pose`.
 * {@link nativePanelAttachment} instead takes the quad's axes from `anchor.localMatrix`.
 */
export function nativePoseAttachment(
  anchor: RenderAnchor | undefined,
  instanceWorld: ArrayLike<number>,
  pose: ArrayLike<number>,
  devices: Partial<Record<RenderAnchorSpace, NativeOverlayDevice>> | undefined,
  heldFollows?: { has(key: string): boolean },
): { index: number; relative: Float64Array } | null {
  if (!anchor || anchor.pair) return null;
  if (anchor.follow && heldFollows?.has(followKey(anchor.space))) return null;
  const device = devices?.[anchor.space];
  if (!device) return null;
  // A smoothed carry defaults to absolute placement (zero micro-jitter). When `relativeCarry` is
  // enabled, attach as `device⁻¹ × smoothed` so SteamVR's compositor keeps tracking through heavy
  // scene stalls. Active joystick push/pull stays absolute so missed worker packets never stall.
  if (anchor.smoothing) {
    return anchor.relativeCarry ? smoothedAttachment(device, pose) : null;
  }
  if (anchor.pushVelocity != null) return null;
  pointerWorld.fromArray(Array.from(instanceWorld, Number));
  if (!(Math.abs(pointerWorld.determinant()) > 1e-15)) return null;
  pointerPose.fromArray(Array.from(pose, Number));
  attachRelative.fromArray(Array.from(anchor.localMatrix, Number))
    .multiply(pointerWorld.invert())
    .multiply(pointerPose);
  if (device.anchorToDevice) {
    attachDevice.fromArray(device.anchorToDevice as number[]);
    attachRelative.premultiply(attachDevice);
  }
  return { index: device.index, relative: new Float64Array(attachRelative.elements) };
}

/**
 * Strip only UI surfaces whose SteamVR quads are *already live and confirmed* (`readySurfaceIds`)
 * from `payload` for the eye pass, keeping their background panels in `ui.depthOnlyPanels`.
 * Surfaces not yet primed stay in the eye image so UI can never vanish.
 */
export function stripReadyNativePanels(
  payload: WebXRRaythreeRenderPayload,
  readySurfaceIds: ReadonlySet<string>,
): WebXRRaythreeRenderPayload {
  if (readySurfaceIds.size === 0) return payload;
  const surfaces = payload.ui.surfaces ?? [];

  const strippedRoots = new Set<number>();
  const depthOnlyPanels: WebXRRaythreeUiPanelSnapshot[] = [];
  for (const surface of surfaces) {
    if (surface.nativeOverlay === false) continue;
    if (!readySurfaceIds.has(surface.surfaceId)) continue;
    strippedRoots.add(surface.rootIndex);
    if (surface.depthPanelIndex !== undefined) {
      const bg = payload.ui.panels[surface.depthPanelIndex];
      if (bg) depthOnlyPanels.push(bg);
    }
  }

  let hasStrippedStereo = false;
  for (const instance of payload.leftEye?.frame?.instances ?? []) {
    const key = nativeInstanceKeyOf(instance);
    if (key && readySurfaceIds.has(key)) {
      hasStrippedStereo = true;
      break;
    }
  }
  if (strippedRoots.size === 0 && !hasStrippedStereo) return payload;

  const ui: WebXRRaythreeUiSnapshot = strippedRoots.size > 0
    ? {
      ...payload.ui,
      panels: payload.ui.panels.filter((p) => !strippedRoots.has(p.rootIndex)),
      texts: payload.ui.texts.filter((t) => !strippedRoots.has(t.rootIndex)),
      images: (payload.ui.images ?? []).filter((img) => !strippedRoots.has(img.rootIndex)),
      depthOnlyPanels,
    }
    : payload.ui;

  if (!hasStrippedStereo) return { ...payload, ui };
  const filterInstances = (
    instances: WebXRRaythreeRenderPayload["leftEye"]["frame"]["instances"],
  ) =>
    instances.filter((instance) => {
      const key = nativeInstanceKeyOf(instance);
      return !(key && readySurfaceIds.has(key));
    });
  const leftEye = {
    ...payload.leftEye,
    frame: { ...payload.leftEye.frame, instances: filterInstances(payload.leftEye.frame.instances) },
  };
  const rightEye = payload.rightEye === payload.leftEye ? leftEye : {
    ...payload.rightEye,
    frame: {
      ...payload.rightEye.frame,
      instances: filterInstances(payload.rightEye.frame.instances),
    },
  };
  return { ...payload, leftEye, rightEye, ui };
}

/**
 * True when the eye pass has nothing left to draw (every visible UI panel, display, stereo box,
 * and pointer is already live as a native SteamVR quad). Skipping the empty eye render avoids
 * `glFinish`/GPU-fence stalls behind heavy VR apps so native overlay transforms stay at full Hz.
 */
export function isEyePayloadEmpty(
  payload: WebXRRaythreeRenderPayload,
  drawDesktopSurfaces: boolean,
): boolean {
  if (payload.ui.panels.length > 0) return false;
  if (payload.ui.texts.length > 0) return false;
  if ((payload.ui.images?.length ?? 0) > 0) return false;
  const instances = payload.leftEye?.frame?.instances;
  if (!instances || instances.length === 0) return true;
  let invisibleMatIds: Set<number> | null = null;
  for (const inst of instances) {
    const ext = inst as typeof inst & {
      renderProps?: PetplayRenderProps;
      desktopSurface?: unknown;
      passthroughCutout?: boolean;
    };
    if (ext.passthroughCutout) return false;
    if (!drawDesktopSurfaces && (ext.renderProps?.overlayRole === "display" || ext.desktopSurface)) {
      continue;
    }
    if (invisibleMatIds === null) {
      invisibleMatIds = new Set<number>();
      for (const mat of payload.leftEye.assets.materials) {
        const m = mat as {
          id: number;
          opacity?: number;
          state?: { colorWrite?: boolean };
        };
        if ((m.opacity !== undefined && m.opacity <= 0) || m.state?.colorWrite === false) {
          invisibleMatIds.add(m.id);
        }
      }
    }
    if (!invisibleMatIds.has(inst.materialId)) return false;
  }
  return true;
}

const NONE: ReadonlySet<string> = new Set();

export type NativeSharedTextureBackend = {
  createPool(width: number, height: number): DmabufBankPool | null;
  bindOverlay(overlayHandle: bigint, sharedHandle: bigint): number;
  finishFence(): number;
  /** Optional non-blocking GPU fence for 1-frame async panel texture pipelining. */
  createGpuFence?: () => Deno.PointerValue;
  waitGpuFence?: (fence: Deno.PointerValue) => number;
  deleteGpuFence?: (fence: Deno.PointerValue) => void;
};

const SHARED_POOL_MAX_BYTES = 128 * 1024 * 1024;
const SHARED_RETIRE_FRAMES = 4;

export type ExternalDisplayTexture = {
  /** Direct D3D11 DXGI shared handle (`TextureType_DXGISharedHandle`, Windows zero-copy). */
  dxgiSharedHandle?: bigint;
  /** Shared handle bound through `bindSharedOverlay` (Linux DMA-BUF / Vulkan). */
  sharedHandle?: bigint;
  width: number;
  height: number;
  /** Monotonic counter bumped when the producer writes a new frame or changes handle. */
  version: number;
};

export class NativePanelOverlayLayer {
  private readonly overlays: OpenVrNativeOverlays;
  private readonly sharedBackend?: NativeSharedTextureBackend;
  /** Producer-published display textures keyed by `displaySourceId`. */
  private readonly externalDisplays = new Map<string, ExternalDisplayTexture>();
  /** Last presented `ExternalDisplayTexture.version` per display quad key. */
  private readonly displayPresentedVersion = new Map<string, number>();
  /** Per-quad 120 Hz velocity-tracked pose smoother while carried (eliminates worker-rate push/pull sawtooth). */
  private readonly carryPoseTrackers = new Map<
    string,
    {
      pos: THREE.Vector3;
      quat: THREE.Quaternion;
      scale: THREE.Vector3;
      frame: THREE.Matrix4;
      lastMs: number;
    }
  >();
  private readonly carryScratchMat = new THREE.Matrix4();
  private readonly carryScratchPos = new THREE.Vector3();
  private readonly carryScratchQuat = new THREE.Quaternion();
  private readonly carryScratchScale = new THREE.Vector3();
  private readonly pointerUnpMat = new THREE.Matrix4();
  private readonly pointerAnchorMat = new THREE.Matrix4();
  private readonly pointerLocalMat = new THREE.Matrix4();
  /** Per-overlay 120 Hz critically-damped width smoother so 1-hand/2-hand resizes glide at vsync. */
  private readonly widthSmoothers = new Map<string, { state: Spring<number>; lastMs: number }>();
  /** Per-hand 120 Hz pointer ray smoother shared by beam and cursor dot so both glide smoothly together. */
  private readonly pointerRaySmoothers = new Map<
    string,
    {
      origin: THREE.Vector3;
      dir: THREE.Vector3;
      originVel: THREE.Vector3;
      dirVel: THREE.Vector3;
      mode: CursorSmoothingMode;
      lastMs: number;
      frameId: number;
    }
  >();
  private presentFrameId = 0;
  /** Active multi-slot zero-copy shared pools keyed by `surfaceId`. */
  private readonly sharedActive = new Map<string, { pool: DmabufBankPool; next: number }>();
  /** In-flight 1-frame async GPU fences for shared panel redraws (waited & bound next vsync). */
  private readonly pendingFences: Array<{
    key: string;
    pool: DmabufBankPool;
    slotIdx: number;
    sharedHandle: bigint;
    width: number;
    height: number;
    stereo: boolean;
    fence: Deno.PointerValue;
  }> = [];
  /** Retired shared pools waiting a few frames before returning to `sharedIdle`. */
  private sharedRetired: Array<{ pool: DmabufBankPool; frames: number }> = [];
  /** Idle shared pools reusable by size, bounded by `SHARED_POOL_MAX_BYTES`. */
  private sharedIdle: Array<{ size: string; bytes: number; pool: DmabufBankPool }> = [];
  private sharedIdleBytes = 0;
  /** Last rendered `(contentRevision, textureWidth, textureHeight, stereo eyes)` per `surfaceId`. */
  private readonly drawn = new Map<
    string,
    { rev: number; w: number; h: number; stereo?: boolean; eyes?: Float64Array }
  >();
  /** Cached local geometry bounds by `geometryId` (for 1-mesh stereo boxes). */
  private readonly geometryBounds = new Map<
    number,
    { min?: [number, number, number]; max?: [number, number, number] }
  >();
  /** Target generation each pointer quad's fixed texture was given in. */
  private readonly pointerTextured = new Map<string, number>();
  /** Last rendered stereo state per stereo key, to skip redraws while eyes stay within tolerance. */
  private readonly stereoDrawn = new Map<
    string,
    { geomId: number; matId: number; assetVersion: number; eyes: Float64Array; w: number; h: number }
  >();
  private readonly eyePoseScratch = new THREE.Matrix4();
  private readonly quadInvScratch = new THREE.Matrix4();
  private readonly eyeInQuadScratch = new THREE.Vector3();
  private readonly leftEyePos = new Float64Array(3);
  private readonly rightEyePos = new Float64Array(3);
  private readonly eyesInQuad = new Float64Array(6);
  private targetGeneration = -1;
  private lastEpoch: string | number | undefined;
  texelsPerPixel = 2;
  readonly stats = {
    panels: 0,
    displays: 0,
    stereo: 0,
    pointers: 0,
    panelRedraws: 0,
    stereoRedraws: 0,
    frames: 0,
    transport: "gl" as "shared" | "gl",
  };

  constructor(
    overlayPointer: Deno.PointerValue,
    keyPrefix: string,
    namePrefix: string,
    sharedBackend?: NativeSharedTextureBackend,
  ) {
    this.sharedBackend = sharedBackend;
    this.stats.transport = sharedBackend ? "shared" : "gl";
    this.overlays = new OpenVrNativeOverlays(
      overlayPointer,
      keyPrefix,
      namePrefix,
      sharedBackend ? (h, sh) => sharedBackend.bindOverlay(h, sh) : undefined,
    );
  }

  /** Surfaces whose SteamVR quads are live and safe to omit from the eye image. */
  readySurfaceIds(): ReadonlySet<string> {
    return this.overlays.readyKeys();
  }

  /** Publish or update a producer-owned shared display texture (`displayOverlayHost`, etc.). */
  setExternalDisplayTexture(sourceId: string, texture: ExternalDisplayTexture): void {
    this.externalDisplays.set(sourceId, texture);
  }

  /** Remove a producer-owned display texture when its capture stops. */
  removeExternalDisplayTexture(sourceId: string): void {
    this.externalDisplays.delete(sourceId);
  }

  /**
   * Velocity-tracked vsync carry pose integration: advances continuously by `pushVelocity * dt`
   * on every vsync and softly corrects drift toward the age-compensated worker target
   * (`targetPos + pushVelocity * sceneAgeSeconds`, `60 ms` spring). Because the target advances
   * with `sceneAgeSeconds` across missed worker packets, dropped worker frames never pull the
   * carried quad backward.
   */
  /**
   * Smooths `widthMeters` at HMD vsync rate (`22 ms` critically-damped `math/time` spring) so
   * worker-rate 1-hand/2-hand resizes glide cleanly across dropped worker frames.
   */
  private smoothWidthMeters(key: string, targetWidth: number, nowMs: number): number {
    if (!Number.isFinite(targetWidth) || targetWidth <= 0) return targetWidth;
    let entry = this.widthSmoothers.get(key);
    if (!entry || nowMs - entry.lastMs > 200) {
      entry = { state: spring.create(targetWidth), lastMs: nowMs };
      this.widthSmoothers.set(key, entry);
      return targetWidth;
    }
    const dt = Math.max(0, Math.min(0.05, (nowMs - entry.lastMs) / 1000));
    entry.lastMs = nowMs;
    if (
      Math.abs(entry.state.value - targetWidth) <= 1e-4 &&
      Math.abs(entry.state.velocity) <= 1e-4
    ) {
      entry.state.value = targetWidth;
      entry.state.velocity = 0;
      return targetWidth;
    }
    spring.damp(entry.state, targetWidth, 0.022, dt);
    return Math.max(0.02, entry.state.value);
  }

  private smoothCarriedPose(
    key: string,
    targetPose: ArrayLike<number>,
    pushVelocity: readonly [number, number, number] | undefined,
    nowMs: number,
    sceneAgeSeconds = 0,
    releaseWhenSettled = false,
  ): ArrayLike<number> {
    this.carryScratchMat.fromArray(targetPose).decompose(
      this.carryScratchPos,
      this.carryScratchQuat,
      this.carryScratchScale,
    );
    const clampedAge = Number.isFinite(sceneAgeSeconds)
      ? Math.max(0, Math.min(0.08, sceneAgeSeconds))
      : 0;
    if (pushVelocity != null && clampedAge > 0) {
      this.carryScratchPos.x += pushVelocity[0] * clampedAge;
      this.carryScratchPos.y += pushVelocity[1] * clampedAge;
      this.carryScratchPos.z += pushVelocity[2] * clampedAge;
    }
    let tracker = this.carryPoseTrackers.get(key);
    if (!tracker || nowMs - tracker.lastMs > 150) {
      tracker = {
        pos: this.carryScratchPos.clone(),
        quat: this.carryScratchQuat.clone(),
        scale: this.carryScratchScale.clone(),
        frame: new THREE.Matrix4(),
        lastMs: nowMs,
      };
      this.carryPoseTrackers.set(key, tracker);
    } else {
      const dt = Math.max(0, Math.min(0.1, (nowMs - tracker.lastMs) / 1000));
      tracker.lastMs = nowMs;
      if (pushVelocity != null) {
        tracker.pos.x += pushVelocity[0] * dt;
        tracker.pos.y += pushVelocity[1] * dt;
        tracker.pos.z += pushVelocity[2] * dt;
        const driftAlpha = 1 - Math.exp(-dt / 0.06);
        tracker.pos.lerp(this.carryScratchPos, driftAlpha);
      } else {
        const settleAlpha = 1 - Math.exp(-dt / 0.024);
        tracker.pos.lerp(this.carryScratchPos, settleAlpha);
      }
      const rotAlpha = 1 - Math.exp(-dt / 0.016);
      tracker.quat.slerp(this.carryScratchQuat, rotAlpha);
      tracker.scale.lerp(this.carryScratchScale, rotAlpha);
      if (
        releaseWhenSettled &&
        pushVelocity == null &&
        tracker.pos.distanceToSquared(this.carryScratchPos) < 2.5e-7
      ) {
        this.carryPoseTrackers.delete(key);
        return targetPose;
      }
    }
    return tracker.frame.compose(tracker.pos, tracker.quat, tracker.scale).elements;
  }

  status() {
    return {
      ...this.stats,
      spareOverlays: this.overlays.spare,
      glUploads: { ...this.overlays.glUploads },
      sizeMismatches: this.overlays.mismatches,
      overlays: this.overlays.status(),
    };
  }

  /**
   * Pure-CPU pose fast path for smoothed absolute carries: submits updated SteamVR transforms
   * immediately after `rendererCarry.resolve` (before the eye pass and GPU fence wait) so carried
   * panels and displays don't sit behind a 10–40 ms GPU/vsync wait before updating.
   */
  updateCarriedTransforms(
    payload: WebXRRaythreeRenderPayload | null,
    view: {
      devices?: Partial<Record<RenderAnchorSpace, NativeOverlayDevice>>;
      heldFollows?: { has(key: string): boolean };
    },
  ): void {
    if (!payload) return;
    for (const surface of payload.ui.surfaces ?? []) {
      const ra = surface.renderAnchor;
      if (!ra?.follow || !ra.smoothing || ra.relativeCarry) continue;
      if (view.heldFollows?.has(followKey(ra.space, ra.pair))) continue;
      if (!this.overlays.has(surface.surfaceId)) continue;
      const camera = nativePanelCamera(surface, this.texelsPerPixel);
      if (!camera) continue;
      const attached = nativePanelAttachment(ra, camera.pose, view.devices, view.heldFollows);
      if (attached != null) continue;
      this.overlays.updatePoseOnly(surface.surfaceId, camera.pose);
    }
    for (const instance of payload.leftEye?.frame?.instances ?? []) {
      const rp = (instance as { renderProps?: PetplayRenderProps }).renderProps;
      if (rp?.overlayRole !== "display" || !rp.overlayKey || !rp.displaySourceId) continue;
      const ra = (instance as Anchored).renderAnchor;
      if (!ra?.follow || !ra.smoothing || ra.relativeCarry) continue;
      if (view.heldFollows?.has(followKey(ra.space, ra.pair))) continue;
      const key = `display.${rp.overlayKey}`;
      if (!this.overlays.has(key)) continue;
      const wm = instance.worldMatrix;
      if (!wm || wm.length < 16) continue;
      const sx = Math.hypot(Number(wm[0]), Number(wm[1]), Number(wm[2]));
      const sy = Math.hypot(Number(wm[4]), Number(wm[5]), Number(wm[6]));
      if (!(sx > 1e-5) || !(sy > 1e-5)) continue;
      const pose = new Float32Array(16);
      pose[0] = Number(wm[0]) / sx;
      pose[1] = Number(wm[1]) / sx;
      pose[2] = Number(wm[2]) / sx;
      pose[4] = Number(wm[4]) / sy;
      pose[5] = Number(wm[5]) / sy;
      pose[6] = Number(wm[6]) / sy;
      const sz = Math.hypot(Number(wm[8]), Number(wm[9]), Number(wm[10])) || 1;
      pose[8] = Number(wm[8]) / sz;
      pose[9] = Number(wm[9]) / sz;
      pose[10] = Number(wm[10]) / sz;
      pose[12] = Number(wm[12]);
      pose[13] = Number(wm[13]);
      pose[14] = Number(wm[14]);
      pose[15] = 1;
      this.overlays.updatePoseOnly(key, pose);
    }
  }

  /**
   * Present all eligible `ui.surfaces` as SteamVR quads. Intended to run AFTER the panorama is
   * submitted so panel redraws never stall panorama presentation.
   */
  present(
    payload: WebXRRaythreeRenderPayload | null,
    renderer: WebXROverlayRaylib,
    view: {
      head?: ArrayLike<number>;
      leftEyeViewMatrix?: ArrayLike<number>;
      rightEyeViewMatrix?: ArrayLike<number>;
      devices?: Partial<Record<RenderAnchorSpace, NativeOverlayDevice>>;
      heldFollows?: { has(key: string): boolean };
      epoch?: string | number;
      assetVersion?: number;
      sceneAgeSeconds?: number;
      onPanelPose?: (row: Record<string, unknown>) => void;
      /** Persistent per-epoch geometry bounds owned by the caller so mode switches keep them. */
      geometryBounds?: ReadonlyMap<
        number,
        { min?: readonly [number, number, number]; max?: readonly [number, number, number] }
      >;
    },
  ): void {
    // Drain 1-frame async GPU fences from the previous frame's panel redraws (~0.05 ms wait
    // instead of 2–12 ms synchronous glFinish stalls). Must run before any pool acquire/retain.
    const completedTextures = new Map<
      string,
      { texture: NativeOverlayTextureInput; stereo: boolean }
    >();
    if (this.pendingFences.length > 0) {
      const waitFence = this.sharedBackend?.waitGpuFence;
      for (let i = 0; i < this.pendingFences.length; i++) {
        const pending = this.pendingFences[i]!;
        try {
          waitFence?.(pending.fence);
        } finally {
          pending.pool.unlockBank(pending.slotIdx);
        }
        completedTextures.set(pending.key, {
          texture: {
            sharedHandle: pending.sharedHandle,
            width: pending.width,
            height: pending.height,
          },
          stereo: pending.stereo,
        });
      }
      this.pendingFences.length = 0;
    }

    if (!payload) {
      if (this.overlays.count > 0 || this.drawn.size > 0) this.retain(NONE, renderer);
      this.stats.panels = 0;
      this.stats.stereo = 0;
      return;
    }
    const newEpoch = view.epoch !== undefined && view.epoch !== this.lastEpoch;
    if (renderer.nativeTargetGeneration !== this.targetGeneration || newEpoch) {
      this.drawn.clear();
      this.stereoDrawn.clear();
      this.targetGeneration = renderer.nativeTargetGeneration;
      this.lastEpoch = view.epoch;
    }
    // Geometry is sent once per epoch, so only a new epoch (fresh producer, recycled asset ids)
    // may forget bounds. Clearing them on a render-target rebuild too (after every Space Move's
    // chaperone change) dropped every laser and cursor quad until the next restart.
    if (newEpoch) this.geometryBounds.clear();
    for (const geom of payload.leftEye.assets.geometries) {
      if (geom.bounds) this.geometryBounds.set(geom.id, geom.bounds);
    }
    const geometryBounds = view.geometryBounds ?? this.geometryBounds;

    const hasEyePoses = Boolean(view.leftEyeViewMatrix && view.rightEyeViewMatrix);
    if (hasEyePoses) {
      this.eyePosition(view.leftEyeViewMatrix!, this.leftEyePos);
      this.eyePosition(view.rightEyeViewMatrix!, this.rightEyePos);
    }

    const surfaces = payload.ui.surfaces ?? [];
    const eligible: Array<{ surface: WebXRRaythreeUiSurfaceSnapshot; camera: NativePanelCamera }> =
      [];
    const keep = new Set<string>();
    for (const surface of surfaces) {
      if (surface.nativeOverlay === false) continue;
      if (keep.has(surface.surfaceId)) continue;
      // Side-by-side stereo quads double the texture width, so cap each eye at 2048px (<= 4096px).
      const maxEyeSize = surface.stereoOverlay === true ? 2048 : 4096;
      const camera = nativePanelCamera(surface, this.texelsPerPixel, maxEyeSize);
      if (!camera) continue;
      keep.add(surface.surfaceId);
      eligible.push({ surface, camera });
    }

    // Group UI items by rootIndex once for surfaces that actually need a redraw this frame.
    let redrawsThisFrame = 0;
    let panelsByRoot: Map<number, WebXRRaythreeUiPanelSnapshot[]> | null = null;
    let textsByRoot: Map<number, WebXRRaythreeUiSnapshot["texts"]> | null = null;
    let imagesByRoot: Map<number, WebXRRaythreeUiSnapshot["images"]> | null = null;

    const ensureGrouped = () => {
      if (panelsByRoot) return;
      panelsByRoot = new Map();
      textsByRoot = new Map();
      imagesByRoot = new Map();
      for (const p of payload.ui.panels) {
        let list = panelsByRoot.get(p.rootIndex);
        if (!list) panelsByRoot.set(p.rootIndex, list = []);
        list.push(p);
      }
      for (const t of payload.ui.texts) {
        let list = textsByRoot.get(t.rootIndex);
        if (!list) textsByRoot.set(t.rootIndex, list = []);
        list.push(t);
      }
      for (const img of payload.ui.images ?? []) {
        let list = imagesByRoot.get(img.rootIndex);
        if (!list) imagesByRoot.set(img.rootIndex, list = []);
        list.push(img);
      }
    };

    // Prioritize never-drawn surfaces first so new panels appear immediately within the redraw cap.
    eligible.sort((a, b) => {
      const aNew = this.drawn.has(a.surface.surfaceId) ? 1 : 0;
      const bNew = this.drawn.has(b.surface.surfaceId) ? 1 : 0;
      return aNew - bNew;
    });

    for (const { surface, camera } of eligible) {
      const stereoEyes = surface.stereoOverlay === true && hasEyePoses
        ? nativePanelStereoEyes(camera, this.leftEyePos, this.rightEyePos)
        : null;
      const useStereo = stereoEyes != null;
      const prev = this.drawn.get(surface.surfaceId);
      let needsDraw = !prev ||
        surface.dynamicOverlay === true ||
        prev.rev !== surface.contentRevision ||
        prev.w !== camera.textureWidth ||
        prev.h !== camera.textureHeight ||
        Boolean(prev.stereo) !== useStereo;

      if (useStereo) {
        this.quadInvScratch.fromArray(camera.pose).invert();
        this.eyeInQuadScratch.fromArray(this.leftEyePos).applyMatrix4(this.quadInvScratch).toArray(
          this.eyesInQuad,
          0,
        );
        this.eyeInQuadScratch.fromArray(this.rightEyePos).applyMatrix4(this.quadInvScratch).toArray(
          this.eyesInQuad,
          3,
        );
        if (!needsDraw && prev?.eyes) {
          const thrSq = stereoEyes.redrawAfter * stereoEyes.redrawAfter;
          const dl = (this.eyesInQuad[0]! - prev.eyes[0]!) ** 2 +
            (this.eyesInQuad[1]! - prev.eyes[1]!) ** 2 +
            (this.eyesInQuad[2]! - prev.eyes[2]!) ** 2;
          const dr = (this.eyesInQuad[3]! - prev.eyes[3]!) ** 2 +
            (this.eyesInQuad[4]! - prev.eyes[4]!) ** 2 +
            (this.eyesInQuad[5]! - prev.eyes[5]!) ** 2;
          if (dl > thrSq || dr > thrSq) needsDraw = true;
        }
      }

      const completed = completedTextures.get(surface.surfaceId);
      let texture: NativeOverlayTextureInput | undefined = completed?.texture;
      let textureStereo = completed?.stereo ?? useStereo;
      if (needsDraw && redrawsThisFrame < MAX_PANEL_REDRAWS_PER_FRAME) {
        ensureGrouped();
        const rootUi: WebXRRaythreeUiSnapshot = {
          textRendering: payload.ui.textRendering,
          panels: panelsByRoot!.get(surface.rootIndex) ?? [],
          texts: textsByRoot!.get(surface.rootIndex) ?? [],
          images: imagesByRoot!.get(surface.rootIndex) ?? [],
        };
        if (rootUi.panels.length + rootUi.texts.length + rootUi.images.length === 0) {
          keep.delete(surface.surfaceId);
          continue;
        }
        const drawnTexture = useStereo
          ? this.renderStereoPanelTexture(
            surface.surfaceId,
            rootUi,
            camera,
            stereoEyes,
            renderer,
          )
          : this.renderPanelTexture(surface.surfaceId, rootUi, camera, renderer);
        if (drawnTexture) {
          texture = drawnTexture;
          textureStereo = useStereo;
        }
        this.drawn.set(surface.surfaceId, {
          rev: surface.contentRevision,
          w: camera.textureWidth,
          h: camera.textureHeight,
          stereo: useStereo,
          eyes: useStereo ? this.eyesInQuad.slice() : undefined,
        });
        redrawsThisFrame++;
        this.stats.panelRedraws++;
      }

      const attached = nativePanelAttachment(
        surface.renderAnchor,
        camera.pose,
        view.devices,
        view.heldFollows,
      ) ?? undefined;
      const nowMs = performance.now();
      let presentedPose: ArrayLike<number> = camera.pose;
      // Only run smoothCarriedPose when resolveRenderAnchors did not already apply CarrySmoother.
      // Running world-space smoothCarriedPose (60 ms drift tau) on top of CarrySmoother during
      // push/pull caused attached KB/UI panels to lag ~350 mm behind CarrySmoother/displayOverlayHost
      // and slam 120+ mm/frame forward when the joystick stopped.
      const ra = surface.renderAnchor;
      const isFrozen = ra?.follow === true &&
        view.heldFollows?.has(followKey(ra.space, ra.pair)) === true;
      const hasCarrySmoothing = Boolean(ra?.smoothing);
      const needsCarrySmooth = ra?.follow === true &&
        !isFrozen &&
        attached == null &&
        !hasCarrySmoothing;
      if (needsCarrySmooth) {
        presentedPose = this.smoothCarriedPose(
          surface.surfaceId,
          camera.pose,
          ra?.pushVelocity,
          nowMs,
          view.sceneAgeSeconds,
        );
      } else {
        this.carryPoseTrackers.delete(surface.surfaceId);
      }
      const presentedWidth = this.smoothWidthMeters(surface.surfaceId, camera.widthMeters, nowMs);
      if (view.onPanelPose && (surface.renderAnchor?.follow || surface.surfaceId !== "chrome:ui-1cuh-1")) {
        const ra = surface.renderAnchor;
        const fk = ra?.follow ? followKey(ra.space, ra.pair) : null;
        view.onPanelPose({
          k: "p",
          f: this.presentFrameId,
          t: +nowMs.toFixed(2),
          id: surface.surfaceId,
          flw: ra?.follow ? 1 : 0,
          frz: fk && view.heldFollows?.has(fk) ? 1 : 0,
          sm: ra?.smoothing ?? 0,
          pv: ra?.pushVelocity ? 1 : 0,
          trk: this.carryPoseTrackers.has(surface.surfaceId) ? 1 : 0,
          att: attached != null ? 1 : 0,
          x: +Number(presentedPose[12]).toFixed(4),
          y: +Number(presentedPose[13]).toFixed(4),
          z: +Number(presentedPose[14]).toFixed(4),
        });
      }
      this.overlays.present({
        key: surface.surfaceId,
        pose: presentedPose,
        device: attached,
        widthMeters: presentedWidth,
        texelAspect: camera.texelAspect,
        texture,
        stereo: textureStereo,
        sortOrder: 0,
      });
    }

    // Stereo mesh groups (animated hands) and static one-mesh box outlines.
    let stereoCount = 0;
    if (view.head && view.leftEyeViewMatrix && view.rightEyeViewMatrix) {
      this.eyePosition(view.leftEyeViewMatrix, this.leftEyePos);
      this.eyePosition(view.rightEyeViewMatrix, this.rightEyePos);
      const headPos = [Number(view.head[12]), Number(view.head[13]), Number(view.head[14])];
      const assetVersion = view.assetVersion ?? 0;
      const depthPanels: WebXRRaythreeUiPanelSnapshot[] = [];
      for (const s of surfaces) {
        if (s.depthPanelIndex !== undefined) {
          const bg = payload.ui.panels[s.depthPanelIndex];
          if (bg) depthPanels.push(bg);
        }
      }
      const groups = new Map<string, typeof payload.leftEye.frame.instances>();
      for (const instance of payload.leftEye.frame.instances) {
        const key = stereoKeyOf(instance);
        if (!key) continue;
        let group = groups.get(key);
        if (!group) groups.set(key, group = []);
        group.push(instance);
      }
      for (const [key, instances] of groups) {
        if (keep.has(key)) continue;
        const instance = instances[0]!;
        const rp = instance.renderProps as PetplayRenderProps | undefined;
        const dynamic = rp?.dynamicOverlay === true;
        const bounds = geometryBounds.get(instance.geometryId);
        if (!bounds) continue;
        const quad = instances.length > 1 || dynamic
          ? nativeStereoMeshGroupQuad(instances, geometryBounds, headPos, this.leftEyePos, this.rightEyePos)
          : nativeStereoBoxQuad(instance.worldMatrix, bounds, headPos, this.leftEyePos, this.rightEyePos);
        if (!quad) continue;
        keep.add(key);
        stereoCount++;
        const density = dynamic ? DYNAMIC_STEREO_TEXELS_PER_METER : STEREO_TEXELS_PER_METER;
        const minimum = dynamic ? DYNAMIC_STEREO_MIN_SIZE : 0;
        const maximum = dynamic ? DYNAMIC_STEREO_MAX_SIZE : 2048;
        const eyeWidth = nativeTextureSize(Math.max(minimum, quad.width * density), maximum);
        const eyeHeight = nativeTextureSize(Math.max(minimum, quad.height * density), maximum);

        this.quadInvScratch.fromArray(quad.pose as unknown as number[]).invert();
        this.eyeInQuadScratch.fromArray(this.leftEyePos).applyMatrix4(this.quadInvScratch).toArray(
          this.eyesInQuad,
          0,
        );
        this.eyeInQuadScratch.fromArray(this.rightEyePos).applyMatrix4(this.quadInvScratch).toArray(
          this.eyesInQuad,
          3,
        );

        const prev = this.stereoDrawn.get(key);
        let movedEnough = dynamic || !prev ||
          prev.geomId !== instance.geometryId ||
          prev.matId !== instance.materialId ||
          prev.assetVersion !== assetVersion ||
          prev.w !== eyeWidth ||
          prev.h !== eyeHeight;
        if (!movedEnough && prev) {
          const thrSq = quad.redrawAfter * quad.redrawAfter;
          const dl = (this.eyesInQuad[0]! - prev.eyes[0]!) ** 2 +
            (this.eyesInQuad[1]! - prev.eyes[1]!) ** 2 +
            (this.eyesInQuad[2]! - prev.eyes[2]!) ** 2;
          const dr = (this.eyesInQuad[3]! - prev.eyes[3]!) ** 2 +
            (this.eyesInQuad[4]! - prev.eyes[4]!) ** 2 +
            (this.eyesInQuad[5]! - prev.eyes[5]!) ** 2;
          movedEnough = dl > thrSq || dr > thrSq;
        }

        let texture: NativeOverlayTextureInput | undefined;
        // The two animated hand tiles must not wait behind static panel redraws.
        if (movedEnough && (dynamic || redrawsThisFrame < MAX_PANEL_REDRAWS_PER_FRAME)) {
          texture = this.renderStereoTexture(
            key,
            eyeWidth,
            eyeHeight,
            payload.leftEye,
            instances,
            quad,
            depthPanels,
            renderer,
          );
          this.stereoDrawn.set(key, {
            geomId: instance.geometryId,
            matId: instance.materialId,
            assetVersion,
            eyes: this.eyesInQuad.slice(),
            w: eyeWidth,
            h: eyeHeight,
          });
          redrawsThisFrame++;
          this.stats.stereoRedraws++;
        }

        this.overlays.present({
          key,
          pose: quad.pose,
          device: (dynamic || instances.length > 1
            ? nativePoseAttachment(
              (instance as Anchored).renderAnchor, instance.worldMatrix, quad.pose, view.devices, view.heldFollows,
            )
            : nativePanelAttachment(
              (instance as Anchored).renderAnchor, quad.pose, view.devices, view.heldFollows,
            )) ?? undefined,
          widthMeters: quad.width,
          texelAspect: (quad.width / eyeWidth) / (quad.height / eyeHeight),
          texture,
          stereo: true,
          sortOrder: rp?.sortOrder ?? 0,
        });
      }
    }

    // Laser beams and cursor dots (`overlayRole: "pointer"`): fixed textures, re-posed each frame.
    this.presentFrameId++;
    const pointerNowMs = performance.now();
    let pointerCount = 0;
    if (view.head) {
      const headPos = [Number(view.head[12]), Number(view.head[13]), Number(view.head[14])] as const;
      for (const instance of payload.leftEye.frame.instances) {
        const key = pointerKeyOf(instance);
        if (!key || keep.has(key)) continue;
        const bounds = geometryBounds.get(instance.geometryId);
        if (!bounds) continue;
        const rp = instance.renderProps as PetplayRenderProps | undefined;
        const anchor = (instance as Anchored).renderAnchor;
        let smoothedRay: { origin: THREE.Vector3; dir: THREE.Vector3 } | undefined;
        // Unsmoothed: the controller-pose ray this frame's quad came from, to attach it by.
        let rawRayWorld: Float32Array | undefined;
        if (rp?.cursorPlane != null && anchor?.space != null) {
          const spaceKey = anchor.space;
          // Follow `presentPose` (predicted to this frame's photons, matching where SteamVR draws
          // the controller) even when smoothing is on: switching to `unpredictedPose` at 10% adds
          // the full motion-to-photon latency (~40-60 ms over Quest 3 Steam Link), making light
          // smoothing feel heavily lagged. The exponential filter damps jitter directly without
          // that latency cliff.
          const smoothingAmount = Math.max(
            0,
            Math.min(
              1,
              Number.isFinite(rp.cursorSmoothing) ? rp.cursorSmoothing! : DEFAULT_CURSOR_SMOOTHING,
            ),
          );
          const smoothingMode: CursorSmoothingMode = rp.cursorSmoothingMode ?? "ema";
          const tau = cursorSmoothingTauSeconds(smoothingAmount);
          const smoothingActive = smoothingAmount > 0;
          const dev = view.devices?.[spaceKey];
          const devPose = dev?.presentPose ?? dev?.unpredictedPose;
          let wm: ArrayLike<number> = instance.worldMatrix;
          if (dev && devPose && anchor.localMatrix) {
            this.pointerUnpMat.fromArray(devPose);
            if (dev.anchorToDevice) {
              this.pointerUnpMat.multiply(this.pointerAnchorMat.fromArray(dev.anchorToDevice));
            }
            this.pointerUnpMat.multiply(this.pointerLocalMat.fromArray(anchor.localMatrix));
            wm = this.pointerUnpMat.elements;
            if (!smoothingActive) rawRayWorld = Float32Array.from(wm);
          }
          const shape = classifyGeometryShape(bounds, wm);
          const zx = Number(wm[8]), zy = Number(wm[9]), zz = Number(wm[10]);
          const zLen = Math.hypot(zx, zy, zz);
          if (shape && zLen > 1e-12) {
            const distFromOrigin = shape.shape === "beam"
              ? zLen * shape.extent[2]
              : (rp.cursorDistance != null && Number.isFinite(rp.cursorDistance) &&
                  rp.cursorDistance > 0
                ? rp.cursorDistance
                : null);
            if (distFromOrigin != null) {
              const rawDir = new THREE.Vector3(-zx / zLen, -zy / zLen, -zz / zLen);
              const center = new THREE.Vector3(...shape.center).applyMatrix4(
                this.carryScratchMat.fromArray(wm),
              );
              const rawOrigin = center.addScaledVector(rawDir, -distFromOrigin);
              let entry = this.pointerRaySmoothers.get(spaceKey);
              if (
                !entry || !smoothingActive || entry.mode !== smoothingMode ||
                pointerNowMs - entry.lastMs > 100
              ) {
                entry = {
                  origin: rawOrigin.clone(),
                  dir: rawDir.clone(),
                  originVel: new THREE.Vector3(),
                  dirVel: new THREE.Vector3(),
                  mode: smoothingMode,
                  lastMs: pointerNowMs,
                  frameId: this.presentFrameId,
                };
                this.pointerRaySmoothers.set(spaceKey, entry);
              } else if (entry.frameId !== this.presentFrameId) {
                const dtS = Math.max(0, Math.min(0.1, (pointerNowMs - entry.lastMs) / 1000));
                if (smoothingMode === "one-euro" && dtS > 0) {
                  const { minCutoffHz, beta } = oneEuroParams(smoothingAmount);
                  const dAlpha = oneEuroAlpha(ONE_EURO_DERIVATIVE_CUTOFF_HZ, dtS);
                  const ox = stepOneEuroAxis(rawOrigin.x, entry.origin.x, entry.originVel.x, minCutoffHz, beta, dAlpha, dtS);
                  const oy = stepOneEuroAxis(rawOrigin.y, entry.origin.y, entry.originVel.y, minCutoffHz, beta, dAlpha, dtS);
                  const oz = stepOneEuroAxis(rawOrigin.z, entry.origin.z, entry.originVel.z, minCutoffHz, beta, dAlpha, dtS);
                  entry.origin.set(ox.pos, oy.pos, oz.pos);
                  entry.originVel.set(ox.vel, oy.vel, oz.vel);
                  const dx = stepOneEuroAxis(rawDir.x, entry.dir.x, entry.dirVel.x, minCutoffHz, beta, dAlpha, dtS);
                  const dy = stepOneEuroAxis(rawDir.y, entry.dir.y, entry.dirVel.y, minCutoffHz, beta, dAlpha, dtS);
                  const dz = stepOneEuroAxis(rawDir.z, entry.dir.z, entry.dirVel.z, minCutoffHz, beta, dAlpha, dtS);
                  entry.dir.set(dx.pos, dy.pos, dz.pos).normalize();
                  entry.dirVel.set(dx.vel, dy.vel, dz.vel);
                  // Angular steering clamp (XSO LimitSteering): caps lag to ~0.43 deg on flicks.
                  const dot = entry.dir.dot(rawDir);
                  if (dot > 0) {
                    const px = entry.dir.x - dot * rawDir.x;
                    const py = entry.dir.y - dot * rawDir.y;
                    const pz = entry.dir.z - dot * rawDir.z;
                    const perpLen = Math.hypot(px, py, pz);
                    const maxPerp = dot * ONE_EURO_MAX_STEERING_TAN;
                    if (perpLen > maxPerp && perpLen > 1e-9) {
                      const inv = ONE_EURO_MAX_STEERING_TAN / perpLen;
                      entry.dir.set(
                        rawDir.x + px * inv,
                        rawDir.y + py * inv,
                        rawDir.z + pz * inv,
                      ).normalize();
                    }
                  } else {
                    entry.dir.copy(rawDir);
                    entry.dirVel.set(0, 0, 0);
                  }
                } else if (tau > 0) {
                  const alpha = 1 - Math.exp(-dtS / tau);
                  entry.origin.lerp(rawOrigin, alpha);
                  entry.dir.lerp(rawDir, alpha).normalize();
                }
                entry.lastMs = pointerNowMs;
                entry.frameId = this.presentFrameId;
              }
              smoothedRay = entry;
            }
          }
        }
        const quad = nativePointerQuad(
          instance.worldMatrix,
          bounds,
          headPos,
          rp?.cursorPlane,
          rp?.cursorDistance,
          smoothedRay,
        );
        const color = renderer.nativeMaterialColor(instance.materialId);
        if (!quad || !color) continue;
        keep.add(key);
        pointerCount++;
        const size = renderer.nativePointerTexture(quad.kind);
        const fresh = !this.overlays.has(key) ||
          this.pointerTextured.get(key) !== this.targetGeneration;
        if (fresh) this.pointerTextured.set(key, this.targetGeneration);
        const texture = fresh ? this.pointerTexture(key, quad.kind, size, renderer) : undefined;
        this.overlays.present({
          key,
          pose: quad.pose,
          // Plane-locked beams and dots share the same 120 Hz smoothed world-space ray, so both
          // stay 100% locked together with zero sink on fast flicks and smooth tremor filtering.
          // Unsmoothed, they attach to the controller by the ray they were placed from, so the
          // compositor carries them with its newest controller pose between our frames, as it
          // does SteamVR's own laser; placed in the world they trail the hand by our frame time
          // (over Steam Link the game's frame rate).
          device: rawRayWorld
            ? nativePoseAttachment(anchor, rawRayWorld, quad.pose, view.devices, view.heldFollows) ??
              undefined
            : quad.planeLocked
            ? undefined
            : nativePoseAttachment(
              anchor,
              instance.worldMatrix,
              quad.pose,
              view.devices,
              view.heldFollows,
            ) ?? undefined,
          widthMeters: quad.width,
          texelAspect: (quad.width / size.width) / (quad.height / size.height),
          texture,
          color,
          sortOrder: quad.kind === "beam" ? POINTER_BEAM_SORT_ORDER : POINTER_DOT_SORT_ORDER,
        });
      }
    }

    // External display quads (`overlayRole: "display"`): producer supplies shared GPU handles,
    // while `overlayRenderOwner` owns the SteamVR overlay handles and drives all poses/carries.
    let displayCount = 0;
    for (const instance of payload.leftEye.frame.instances) {
      const key = displayKeyOf(instance);
      if (!key || keep.has(key)) continue;
      const rp = instance.renderProps as PetplayRenderProps | undefined;
      const sourceId = rp?.displaySourceId ?? rp?.overlayKey;
      if (!sourceId) continue;
      const ext = this.externalDisplays.get(sourceId);
      if (!ext || ext.width <= 0 || ext.height <= 0) continue;
      if (ext.dxgiSharedHandle == null && ext.sharedHandle == null) continue;
      const bounds = geometryBounds.get(instance.geometryId);
      if (!bounds?.min || !bounds?.max) continue;
      const wm = instance.worldMatrix;
      axisX.set(Number(wm[0]), Number(wm[1]), Number(wm[2]));
      axisY.set(Number(wm[4]), Number(wm[5]), Number(wm[6]));
      axisZ.crossVectors(axisX, axisY);
      const area = axisZ.length();
      if (!(area > 1e-12)) continue;
      axisZ.divideScalar(area);
      const localW = Math.max(1e-6, bounds.max[0] - bounds.min[0]);
      const localH = Math.max(1e-6, bounds.max[1] - bounds.min[1]);
      const widthMeters = axisX.length() * localW;
      const heightMeters = axisY.length() * localH;
      if (!(widthMeters > 1e-4) || !(heightMeters > 1e-4)) continue;
      axisX.normalize();
      axisY.crossVectors(axisZ, axisX).normalize();
      origin.set(Number(wm[12]), Number(wm[13]), Number(wm[14]));
      const pose = new Float32Array(16);
      cameraScratch.makeBasis(axisX, axisY, axisZ).setPosition(origin).toArray(pose);

      const crop = rp?.displayCrop ?? { x: 0, y: 0, width: 1, height: 1 };
      const textureBounds: NativeOverlayTextureBounds = withOverlayFlipY(
        ext.dxgiSharedHandle != null
          ? textureBoundsForDirectXCrop(crop)
          : textureBoundsForTopDownCrop(crop),
      );
      const cropTexW = Math.max(1, ext.width * crop.width);
      const cropTexH = Math.max(1, ext.height * crop.height);
      const texelAspect = (widthMeters / cropTexW) / (heightMeters / cropTexH);
      const prevVersion = this.displayPresentedVersion.get(key);
      const texture: NativeOverlayTextureInput | undefined = prevVersion !== ext.version
        ? (ext.dxgiSharedHandle != null
          ? { dxgiSharedHandle: ext.dxgiSharedHandle, width: ext.width, height: ext.height }
          : { sharedHandle: ext.sharedHandle!, width: ext.width, height: ext.height })
        : undefined;
      if (texture) this.displayPresentedVersion.set(key, ext.version);
      const opacity = rp?.displayOpacity != null ? Math.max(0, Math.min(1, rp.displayOpacity)) : 1;
      const anchor = (instance as Anchored).renderAnchor;
      const device = nativePoseAttachment(
        anchor,
        wm,
        pose,
        view.devices,
        view.heldFollows,
      ) ?? undefined;
      const nowMs = performance.now();
      const isFrozenDisplay = anchor?.follow === true &&
        view.heldFollows?.has(followKey(anchor.space, anchor.pair)) === true;
      let presentedPose: ArrayLike<number> = pose;
      if (anchor?.follow && !isFrozenDisplay && device == null) {
        presentedPose = this.smoothCarriedPose(
          key,
          pose,
          anchor.pushVelocity,
          nowMs,
          view.sceneAgeSeconds,
        );
      } else {
        this.carryPoseTrackers.delete(key);
      }
      const presentedWidth = this.smoothWidthMeters(key, widthMeters, nowMs);
      keep.add(key);
      displayCount++;
      this.overlays.present({
        key,
        pose: presentedPose,
        device,
        widthMeters: presentedWidth,
        texelAspect,
        texture,
        textureBounds,
        curvature: rp?.displayCurvature ?? 0,
        color: [1, 1, 1, opacity],
        sortOrder: rp?.sortOrder ?? 0,
      });
    }

    this.retain(keep, renderer);
    this.stats.panels = keep.size - stereoCount - pointerCount - displayCount;
    this.stats.displays = displayCount;
    this.stats.stereo = stereoCount;
    this.stats.pointers = pointerCount;
    this.stats.frames++;
  }

  private eyePosition(viewMatrix: ArrayLike<number>, target: Float64Array): void {
    const e = this.eyePoseScratch.fromArray(viewMatrix as number[]).invert().elements;
    target[0] = e[12]!;
    target[1] = e[13]!;
    target[2] = e[14]!;
  }

  private renderStereoTexture(
    key: string,
    eyeWidth: number,
    eyeHeight: number,
    extraction: WebXRRaythreeRenderPayload["leftEye"],
    instances: WebXRRaythreeRenderPayload["leftEye"]["frame"]["instances"],
    eyes: {
      left: { viewMatrix: Float32Array; projectionMatrix: Float32Array };
      right: { viewMatrix: Float32Array; projectionMatrix: Float32Array };
    },
    depthPanels: WebXRRaythreeUiPanelSnapshot[],
    renderer: WebXROverlayRaylib,
  ): NativeOverlayTextureInput {
    const backend = this.sharedBackend;
    if (backend) {
      const entry = this.acquireSharedPool(key, eyeWidth * 2, eyeHeight, backend);
      if (entry) {
        const slotIdx = entry.next;
        entry.next = (entry.next + 1) % entry.pool.bankCount;
        const slot = entry.pool.slots[slotIdx]!;
        const lockErr = entry.pool.lockBank(slotIdx);
        if (lockErr !== 0) throw new Error(`Shared native stereo lockBank failed: ${lockErr}`);
        try {
          renderer.renderNativeStereoIntoFbo(
            slot,
            eyeWidth,
            eyeHeight,
            extraction,
            instances,
            eyes,
            depthPanels,
          );
          backend.finishFence();
        } finally {
          entry.pool.unlockBank(slotIdx);
        }
        this.stats.transport = "shared";
        return { sharedHandle: slot.sharedHandle, width: eyeWidth * 2, height: eyeHeight };
      }
    }
    this.stats.transport = "gl";
    return {
      id: renderer.renderNativeStereo(
        key,
        eyeWidth,
        eyeHeight,
        extraction,
        instances,
        eyes,
        depthPanels,
      ),
      width: eyeWidth * 2,
      height: eyeHeight,
    };
  }

  /** The pointer picture in a shared slot when the zero-copy backend is up, else its GL texture. */
  private pointerTexture(
    key: string,
    kind: "beam" | "dot",
    size: { id: number; width: number; height: number },
    renderer: WebXROverlayRaylib,
  ): NativeOverlayTextureInput {
    const backend = this.sharedBackend;
    const entry = backend ? this.acquireSharedPool(key, size.width, size.height, backend) : null;
    if (!backend || !entry) return size;
    const slotIdx = entry.next;
    entry.next = (entry.next + 1) % entry.pool.bankCount;
    const slot = entry.pool.slots[slotIdx]!;
    const lockErr = entry.pool.lockBank(slotIdx);
    if (lockErr !== 0) throw new Error(`Shared native pointer lockBank failed: ${lockErr}`);
    try {
      renderer.writeNativePointerInto(slot.colorTexture, kind);
      backend.finishFence();
    } finally {
      entry.pool.unlockBank(slotIdx);
    }
    return { sharedHandle: slot.sharedHandle, width: size.width, height: size.height };
  }

  private renderPanelTexture(
    key: string,
    rootUi: WebXRRaythreeUiSnapshot,
    camera: NativePanelCamera,
    renderer: WebXROverlayRaylib,
  ): NativeOverlayTextureInput | undefined {
    const backend = this.sharedBackend;
    if (backend) {
      const entry = this.acquireSharedPool(key, camera.textureWidth, camera.textureHeight, backend);
      if (entry) {
        const slotIdx = entry.next;
        entry.next = (entry.next + 1) % entry.pool.bankCount;
        const slot = entry.pool.slots[slotIdx]!;
        const lockErr = entry.pool.lockBank(slotIdx);
        if (lockErr !== 0) throw new Error(`Shared native panel lockBank failed: ${lockErr}`);
        let deferred = false;
        try {
          renderer.renderNativePanelIntoFbo(
            slot,
            camera.textureWidth,
            camera.textureHeight,
            rootUi,
            camera,
          );
          // For already-mounted panels on a 3+ bank pool, pipeline the GPU fence asynchronously
          // (waited & bound next frame) so panel redraws never stall the vsync loop in glFinish
          // and never overwrite the bank SteamVR is still scanning out.
          if (
            backend.createGpuFence && backend.waitGpuFence && entry.pool.bankCount >= 3 &&
            this.overlays.has(key)
          ) {
            const fence = backend.createGpuFence();
            if (fence) {
              this.pendingFences.push({
                key,
                pool: entry.pool,
                slotIdx,
                sharedHandle: slot.sharedHandle,
                width: camera.textureWidth,
                height: camera.textureHeight,
                stereo: false,
                fence,
              });
              deferred = true;
            }
          }
          if (!deferred) backend.finishFence();
        } finally {
          if (!deferred) entry.pool.unlockBank(slotIdx);
        }
        this.stats.transport = "shared";
        if (deferred) return undefined;
        return {
          sharedHandle: slot.sharedHandle,
          width: camera.textureWidth,
          height: camera.textureHeight,
        };
      }
    }
    this.stats.transport = "gl";
    return {
      id: renderer.renderNativePanel(key, rootUi, camera),
      width: camera.textureWidth,
      height: camera.textureHeight,
    };
  }

  private renderStereoPanelTexture(
    key: string,
    rootUi: WebXRRaythreeUiSnapshot,
    camera: NativePanelCamera,
    eyes: {
      left: { viewMatrix: Float32Array; projectionMatrix: Float32Array };
      right: { viewMatrix: Float32Array; projectionMatrix: Float32Array };
    },
    renderer: WebXROverlayRaylib,
  ): NativeOverlayTextureInput | undefined {
    const eyeWidth = camera.textureWidth;
    const eyeHeight = camera.textureHeight;
    const backend = this.sharedBackend;
    if (backend) {
      const entry = this.acquireSharedPool(key, eyeWidth * 2, eyeHeight, backend);
      if (entry) {
        const slotIdx = entry.next;
        entry.next = (entry.next + 1) % entry.pool.bankCount;
        const slot = entry.pool.slots[slotIdx]!;
        const lockErr = entry.pool.lockBank(slotIdx);
        if (lockErr !== 0) {
          throw new Error(`Shared native stereo panel lockBank failed: ${lockErr}`);
        }
        let deferred = false;
        try {
          renderer.renderNativeStereoPanelIntoFbo(slot, eyeWidth, eyeHeight, rootUi, eyes);
          if (
            backend.createGpuFence && backend.waitGpuFence && entry.pool.bankCount >= 3 &&
            this.overlays.has(key)
          ) {
            const fence = backend.createGpuFence();
            if (fence) {
              this.pendingFences.push({
                key,
                pool: entry.pool,
                slotIdx,
                sharedHandle: slot.sharedHandle,
                width: eyeWidth * 2,
                height: eyeHeight,
                stereo: true,
                fence,
              });
              deferred = true;
            }
          }
          if (!deferred) backend.finishFence();
        } finally {
          if (!deferred) entry.pool.unlockBank(slotIdx);
        }
        this.stats.transport = "shared";
        if (deferred) return undefined;
        return { sharedHandle: slot.sharedHandle, width: eyeWidth * 2, height: eyeHeight };
      }
    }
    this.stats.transport = "gl";
    return {
      id: renderer.renderNativeStereoPanel(key, eyeWidth, eyeHeight, rootUi, eyes),
      width: eyeWidth * 2,
      height: eyeHeight,
    };
  }

  private acquireSharedPool(
    key: string,
    width: number,
    height: number,
    backend: NativeSharedTextureBackend,
  ): { pool: DmabufBankPool; next: number } | null {
    let entry = this.sharedActive.get(key);
    if (entry && (entry.pool.width !== width || entry.pool.height !== height)) {
      this.sharedRetired.push({ pool: entry.pool, frames: SHARED_RETIRE_FRAMES });
      this.sharedActive.delete(key);
      entry = undefined;
    }
    if (!entry) {
      const size = `${width}x${height}`;
      let pool: DmabufBankPool | null = null;
      for (let i = this.sharedIdle.length - 1; i >= 0; i--) {
        const idle = this.sharedIdle[i]!;
        if (idle.size === size) {
          this.sharedIdle.splice(i, 1);
          this.sharedIdleBytes -= idle.bytes;
          pool = idle.pool;
          break;
        }
      }
      pool ??= backend.createPool(width, height);
      if (!pool) return null;
      entry = { pool, next: 0 };
      this.sharedActive.set(key, entry);
    }
    return entry;
  }

  private poolSharedPool(pool: DmabufBankPool): void {
    const bytes = pool.width * pool.height * 8 * pool.bankCount;
    if (bytes > SHARED_POOL_MAX_BYTES) {
      pool.destroy();
      return;
    }
    this.sharedIdle.push({ size: `${pool.width}x${pool.height}`, bytes, pool });
    this.sharedIdleBytes += bytes;
    while (this.sharedIdleBytes > SHARED_POOL_MAX_BYTES && this.sharedIdle.length > 0) {
      const oldest = this.sharedIdle.shift()!;
      this.sharedIdleBytes -= oldest.bytes;
      oldest.pool.destroy();
    }
  }

  private retain(keep: ReadonlySet<string>, renderer: WebXROverlayRaylib): void {
    this.overlays.retain(keep);
    const held = this.overlays.keys();
    renderer.retainNativeTargets(held);
    for (const [key, entry] of this.sharedActive) {
      if (held.has(key)) continue;
      this.sharedRetired.push({ pool: entry.pool, frames: SHARED_RETIRE_FRAMES });
      this.sharedActive.delete(key);
    }
    if (this.sharedRetired.length > 0) {
      this.sharedRetired = this.sharedRetired.filter((retired) => {
        if (--retired.frames > 0) return true;
        this.poolSharedPool(retired.pool);
        return false;
      });
    }
    for (const key of this.drawn.keys()) if (!held.has(key)) this.drawn.delete(key);
    for (const key of this.stereoDrawn.keys()) if (!held.has(key)) this.stereoDrawn.delete(key);
    for (const key of this.pointerTextured.keys()) {
      if (!held.has(key)) this.pointerTextured.delete(key);
    }
  }

  clear(renderer: WebXROverlayRaylib | null): void {
    if (this.pendingFences.length > 0) {
      for (let i = 0; i < this.pendingFences.length; i++) {
        const pending = this.pendingFences[i]!;
        try {
          this.sharedBackend?.deleteGpuFence?.(pending.fence);
        } finally {
          pending.pool.unlockBank(pending.slotIdx);
        }
      }
      this.pendingFences.length = 0;
    }
    try {
      this.overlays.cleanup();
    } catch (error) {
      console.warn("[native-overlays] cleanup:", error);
    }
    this.drawn.clear();
    this.stereoDrawn.clear();
    this.pointerTextured.clear();
    this.geometryBounds.clear();
    for (const entry of this.sharedActive.values()) entry.pool.destroy();
    this.sharedActive.clear();
    for (const retired of this.sharedRetired) retired.pool.destroy();
    this.sharedRetired = [];
    for (const idle of this.sharedIdle) idle.pool.destroy();
    this.sharedIdle = [];
    this.sharedIdleBytes = 0;
    try {
      renderer?.clearNativeTargets();
    } catch (error) {
      console.warn("[native-overlays] target cleanup:", error);
    }
  }
}
