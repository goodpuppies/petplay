import type * as THREE from "three";
import type { CursorSmoothingMode } from "./cursorSmoothing.ts";
import type { RenderAnchor } from "./overlayRenderTracking.ts";

export type PetplayOverlayRole =
  | "auto"
  | "panorama"
  | "panel"
  | "stereo"
  | "quad"
  | "pointer"
  | "display";

/**
 * Typed render metadata attached to a Three.js subtree via `<PetplayElement renderProps={...}>`
 * and forwarded onto Raythree `RenderInstance.renderProps` by `anchoredLowerers()`.
 *
 * Replaces ad-hoc untyped `userData` flags for custom elements whose rendering intent/layering
 * cannot be inferred from plain geometry alone.
 */
export type PetplayRenderProps = {
  /** Stable key when the element is promoted to its own SteamVR overlay. */
  overlayKey?: string;
  /** Explicit overlay classification; omit or `"auto"` to infer from geometry bounds. */
  overlayRole?: PetplayOverlayRole;
  /** Set `false` to opt out of native quad promotion and keep this subtree in the eye image. */
  nativeOverlay?: boolean;
  /** Set `true` for view-dependent or animated surfaces that must redraw every frame on a quad. */
  dynamicOverlay?: boolean;
  /**
   * Set `true` to render a promoted UI surface as a side-by-side stereo OpenVR quad using
   * off-axis per-eye frustums (`throughQuad`), preserving true binocular 3D uikit depth (e.g.
   * raised/depressing keyboard keys).
   */
  stereoOverlay?: boolean;
  /**
   * What is in front of what, whatever its depth; 0 by default. SteamVR's order for an element that
   * is an overlay of its own. In the eye pass it orders UI, and UI above 0 is in front of meshes too.
   */
  sortOrder?: number;
  /** Draw over UI in the eye pass. */
  hudOverUi?: boolean;
  /** Not in pictures of the scene (`classes/scenePicture.ts`); neither are pointers. */
  hiddenInPictures?: boolean;
  /**
   * UI drawn only from its front (+Z) side in the eye pass. The UI pass draws double-sided with
   * the depth test off, so rear-mounted UI (a display's backplate) otherwise paints over the
   * display in front of it.
   */
  singleSided?: boolean;
  /**
   * World-space hit plane `[px, py, pz, nx, ny, nz]` for a pointer cursor dot or laser beam.
   * Lets `NativePanelOverlayLayer.present` re-intersect the fresh vsync controller ray against
   * the target surface plane so the cursor sits flush on the surface with zero lag or clipping.
   */
  cursorPlane?: readonly [number, number, number, number, number, number];
  /**
   * The off-thread scene source (`chrome`, `settings`) whose surface the pointer is on. Its
   * `cursorPlane` is several frames old by the time it is drawn, so the renderer replaces it with
   * its own ray hit (`OverlayRayArbiter.placeCursors`).
   */
  cursorSource?: string;
  /** Set by the renderer with that `cursorPlane`: what the surface is anchored to, if anything. */
  cursorAnchor?: RenderAnchor;
  /** The dot is on a desktop picture, which a renderer drawing that picture paints it into. */
  cursorOnDesktop?: boolean;
  /** Distance from the laser ray origin to the cursor dot center, for exact ray-origin recovery. */
  cursorDistance?: number;
  /** User-configured cursor smoothing amount (`0` off to `1` maximum). */
  cursorSmoothing?: number;
  /** Cursor smoothing filter algorithm (`"ema"` or `"one-euro"`). */
  cursorSmoothingMode?: CursorSmoothingMode;
  /** Producer texture source id for `overlayRole: "display"` quads owned by `overlayRenderOwner`. */
  displaySourceId?: string;
  /** Normalized `[0..1]` crop sub-rectangle for `overlayRole: "display"` quads. */
  displayCrop?: { x: number; y: number; width: number; height: number };
  /** Cylindrical curvature `0..1` for `overlayRole: "display"` quads. */
  displayCurvature?: number;
  /** Opacity `0..1` for `overlayRole: "display"` quads. */
  displayOpacity?: number;
  /**
   * The scene source (`classes/sceneActors/sceneSource.tsx`) whose actor gets a controller ray
   * that hits this mesh's bounding box. UI surfaces and displays are found without it.
   */
  rayVolume?: string;
};

/** `sortOrder` of a mark on something: over windows (0) and the eye image (1), not over the cursor. */
export const MARK_SORT_ORDER = 2;

export const PETPLAY_RENDER_PROPS_KEY = "petplayRenderProps";

/**
 * Walk from `object` up to the scene root, merging any `<PetplayElement>` renderProps (nearest
 * descendant wins on conflicting keys). Returns `undefined` when no ancestor declares renderProps.
 */
export function resolvePetplayRenderProps(
  object: THREE.Object3D,
): PetplayRenderProps | undefined {
  let merged: PetplayRenderProps | undefined;
  for (let node: THREE.Object3D | null = object; node !== null; node = node.parent) {
    const props = node.userData?.[PETPLAY_RENDER_PROPS_KEY] as PetplayRenderProps | undefined;
    if (!props) continue;
    merged = merged ? { ...props, ...merged } : { ...props };
  }
  return merged;
}

export type InferredGeometryShape = {
  shape: "flat" | "beam" | "box";
  /** Local-space half-extents `[hx, hy, hz]` derived from the geometry's AABB. */
  extent: [number, number, number];
  /** Local-space AABB center `[cx, cy, cz]`. */
  center: [number, number, number];
};

/**
 * Automatically classify a mesh from its local AABB (`GeometryAsset.bounds.min/max`) and
 * `worldMatrix` scale:
 * - `"flat"`: Z thickness is effectively zero while X and Y are positive (planes, circles, cards).
 * - `"beam"`: elongated along local Z (`worldLenZ / worldThick > 10`, thin X/Y) — laser rays.
 * - `"box"`: general 3D volume with positive extents on all three axes.
 */
export function classifyGeometryShape(
  bounds: { min?: readonly [number, number, number]; max?: readonly [number, number, number] } | undefined,
  worldMatrix: ArrayLike<number>,
): InferredGeometryShape | null {
  if (!bounds?.min || !bounds?.max) return null;
  const hx = (bounds.max[0] - bounds.min[0]) * 0.5;
  const hy = (bounds.max[1] - bounds.min[1]) * 0.5;
  const hz = (bounds.max[2] - bounds.min[2]) * 0.5;
  const center: [number, number, number] = [
    (bounds.min[0] + bounds.max[0]) * 0.5,
    (bounds.min[1] + bounds.max[1]) * 0.5,
    (bounds.min[2] + bounds.max[2]) * 0.5,
  ];
  const sx = Math.hypot(Number(worldMatrix[0]), Number(worldMatrix[1]), Number(worldMatrix[2]));
  const sy = Math.hypot(Number(worldMatrix[4]), Number(worldMatrix[5]), Number(worldMatrix[6]));
  const sz = Math.hypot(Number(worldMatrix[8]), Number(worldMatrix[9]), Number(worldMatrix[10]));
  const wx = hx * 2 * sx;
  const wy = hy * 2 * sy;
  const wz = hz * 2 * sz;

  if (wx > 1e-6 && wy > 1e-6 && wz <= 1e-4) {
    return { shape: "flat", extent: [hx, hy, hz], center };
  }
  const thickness = Math.max(wx, wy);
  if (wz > 1e-5 && thickness > 1e-6 && thickness < 0.05 && wz / thickness > 10) {
    return { shape: "beam", extent: [hx, hy, hz], center };
  }
  if (wx > 1e-6 && wy > 1e-6 && wz > 1e-6) {
    return { shape: "box", extent: [hx, hy, hz], center };
  }
  return null;
}
