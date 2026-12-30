import * as THREE from "three";
// Every actor that draws uikit extracts it here, and so gets the pointers' fast path too.
import "./uikitPointerBounds.ts";
import { getTextRenderingSettings, type TextRenderingSettings } from "./textRenderingSettings.ts";
import { captureVectorTextGlyphs, type VectorTextGeometrySource } from "./vectorTextGlyphs.ts";
import { type Anchored, captureRenderAnchor, type RenderAnchor } from "./overlayRenderTracking.ts";
import { resolvePetplayRenderProps } from "./renderProps.ts";
import type { InstancedBufferAttribute, Material, Object3D } from "three";
import type { RootContext } from "../submodules/threewebxrwebgpudeno/submodules/uikit/packages/uikit/src/context.ts";
import { Component } from "../submodules/threewebxrwebgpudeno/submodules/uikit/packages/uikit/src/components/component.ts";
import { InstancedPanelMesh } from "../submodules/threewebxrwebgpudeno/submodules/uikit/packages/uikit/src/panel/instance/mesh.ts";
import {
  type OrderInfo,
  orderInfoKey,
} from "../submodules/threewebxrwebgpudeno/submodules/uikit/packages/uikit/src/order.ts";

export type WebXRRaythreeUiOrderInfo = {
  majorIndex: number;
  minorIndex: number;
  elementType: number;
  patchIndex: number;
};

export type WebXRRaythreeUiPanelSnapshot = Anchored & {
  worldMatrix: Float32Array;
  data: Float32Array;
  clipping: Float32Array;
  instanceIndex: number;
  renderOrder: number;
  depthTest: boolean;
  depthWrite: boolean;
  orderInfo?: WebXRRaythreeUiOrderInfo;
  /**
   * Which uikit root this came from.
   *
   * The UI pass draws with the depth test off, so layering is draw order alone.
   * Within one root uikit's own ordering is meaningful, but *between* roots there
   * is none — every panel reports order info 0/0/0/0 and `instanceIndex` is just
   * the order uikit happened to allocate slots. Two roots at different depths
   * (a keyboard and the wrist overlay) therefore interleave arbitrarily, and the
   * further one can paint over the nearer. Grouping by root lets the renderer
   * sort roots back-to-front and keep uikit's ordering inside each.
   */
  rootIndex: number;
};

/**
 * An image drawn as a UI panel's *fill*, not as an element inside one.
 *
 * That distinction is load-bearing. Ancestor clipping (`uClipping`) is four
 * half-space planes — an axis-aligned rectangle that knows nothing about corner
 * radius — so a child panel sitting in a rounded corner would fill the area the
 * curve cuts away. Drawing the image as the panel's own fill sends it through
 * that panel's rounded-rect SDF instead, so it gets the exact corner the flat
 * fill would have had, with the border still drawn over it.
 *
 * It also cannot be a mesh: the wrist menu subtree is marked
 * `bridge: { kind: "skip" }`, so raythree never extracts anything under it.
 * The UI snapshot is the only way in.
 */
export type WebXRRaythreeUiImageUserData = {
  /** Key into the renderer's texture registry. Only a string crosses this boundary. */
  texture: string;
  /** Optional procedural surface shader id (e.g. "glass-chrome") rendered in place of a static image. */
  shader?: string;
  /** Panel size in uikit px; the renderer scales its unit quad by this. */
  width: number;
  height: number;
  /** Per-corner radius, in the same units as the panel shader expects. */
  borderRadius?: [number, number, number, number];
  /** How the image fills its box when the aspect ratios disagree. */
  fit?: "cover" | "contain" | "stretch";
  /**
   * Focal point for `cover`/`contain`, 0..1 on each axis. 0.5 centres the crop; 1 on x
   * keeps the right edge, which is what the clock wallpaper wants.
   */
  focus?: [number, number];
  /** Optional hex color multiplier (e.g. `"#ffffff"`). */
  tint?: string;
  /** When true, fills with `tint` RGB modulated by texture alpha (for monochrome icons). */
  alphaMask?: boolean;
  opacity?: number;
};

export type WebXRRaythreeUiImageSnapshot = WebXRRaythreeUiImageUserData & Anchored & {
  worldMatrix: Float32Array;
  /**
   * uikit's z-order for this node, on the same terms as a panel's. The UI pass
   * runs with the depth test off, so draw order *is* the layering — an image has
   * to interleave with panels rather than being drawn as a separate phase, or it
   * lands either behind the shell or on top of its own tile's contents.
   *
   * `Content` calls `setupRenderOrder` on its descendants, so the mesh inside it
   * carries the same order key panels do.
   */
  orderInfo?: WebXRRaythreeUiOrderInfo;
  renderOrder: number;
  /** See {@link WebXRRaythreeUiPanelSnapshot.rootIndex}. */
  rootIndex: number;
};

export type WebXRRaythreeUiTextSnapshot = Anchored & {
  worldMatrix: Float32Array;
  text: string;
  color: [number, number, number, number];
  fontSize: number;
  align: "left" | "center" | "right";
  anchorX: "left" | "center" | "right";
  /** MSDF atlas id the baked UVs belong to. See {@link WebXRRaythreeTextUserData.font}. */
  font?: string;
  /** See {@link WebXRRaythreeUiPanelSnapshot.rootIndex}. */
  rootIndex: number;
  /** Four world-space planes (normal, constant) of the scroll boxes around it; absent when unclipped. */
  clipping?: Float32Array;
  bounds: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  };
  /** Per-glyph quad geometry in mesh-local space (from MSDFTextGeometry). */
  geometry?: {
    /** Existing layout's vector placements, packed by captureVectorTextGlyphs. */
    vectorGlyphs?: Float32Array;
    positions: Float32Array; // itemSize=2
    uvs: Float32Array; // itemSize=2
    indices: Uint16Array | Uint32Array;
    version: number;
    /** Stable producer geometry identity and monotonic snapshot revision for transport. */
    id?: number;
    revision?: number;
  };
};

/**
 * Named offsets into uikit's 16-float packed `panel.data` attribute (`aData0..3`).
 * Avoids hardcoding magic indices across renderers, native overlays, and tests.
 */
export const UI_PANEL_DATA = {
  COLOR_R: 4,
  COLOR_G: 5,
  COLOR_B: 6,
  OPACITY: 7,
  BORDER_RADIUS_PACKED: 8,
  BORDER_OPACITY: 12,
  WIDTH_PX: 14,
  HEIGHT_PX: 15,
} as const;

/** Minimum panel opacity to act as a surface's opaque depth-coverage stand-in. */
export const UI_DEPTH_STAND_IN_MIN_OPACITY = 0.5;

/**
 * Typed per-root UI surface descriptor exported alongside `panels`/`texts`/`images`.
 * Gives native overlays, the eye renderer, and scene-stream stable root identity, a monotonic
 * `contentRevision` (bumped only when content/clipping/text-rendering changes, not on pure
 * tracking motion), unified depth-coverage info, and `<PetplayElement>` render policy.
 */
export type WebXRRaythreeUiSurfaceSnapshot = Anchored & {
  /** Stable for the root's lifetime (scoped to scene epoch, or explicit `overlayKey`). */
  surfaceId: string;
  /** Matches `rootIndex` on this extraction's panels, texts, and images. */
  rootIndex: number;
  /** Maps the unit square (-0.5..0.5 in X and Y, Z = 0) onto the root's rectangle in world space. */
  worldMatrix: Float32Array;
  /** Root size in uikit pixels. */
  pixelWidth: number;
  pixelHeight: number;
  /** Monotonic per-surface content revision; unchanged when only tracked pose moves. */
  contentRevision: number;
  /** Index into `ui.panels` of the largest opaque background panel for depth coverage, if any. */
  depthPanelIndex?: number;
  /** `false` opts this surface out of native quad promotion (keeps it in the eye image). */
  nativeOverlay?: boolean;
  /** `true` when the surface contains view-dependent/animated shaders (e.g. `glass-chrome`). */
  dynamicOverlay?: boolean;
  /** `true` to present this UI surface as a side-by-side stereo quad with true 3D uikit depth. */
  stereoOverlay?: boolean;
  /** See {@link PetplayRenderProps.singleSided}: the eye pass skips it when seen from behind. */
  singleSided?: boolean;
  /** See {@link PetplayRenderProps.sortOrder}. */
  sortOrder?: number;
};

/**
 * The order to draw UI roots in: by `sortOrder`, then far to near. Depth alone cannot put a mark in
 * front of the window it sits on, which reaches nearer than the mark once it is tilted.
 */
export function uiRootDrawOrder(
  depths: ReadonlyMap<number, number>,
  surfaces: readonly Pick<WebXRRaythreeUiSurfaceSnapshot, "rootIndex" | "sortOrder">[] = [],
): { rootIndex: number; sortOrder: number }[] {
  const orders = new Map(surfaces.map(({ rootIndex, sortOrder }) => [rootIndex, sortOrder ?? 0]));
  return [...depths.keys()]
    .map((rootIndex) => ({ rootIndex, sortOrder: orders.get(rootIndex) ?? 0 }))
    .sort((a, b) =>
      a.sortOrder - b.sortOrder || depths.get(b.rootIndex)! - depths.get(a.rootIndex)!
    );
}

export type WebXRRaythreeUiSnapshot = {
  textRendering?: TextRenderingSettings;
  panels: WebXRRaythreeUiPanelSnapshot[];
  texts: WebXRRaythreeUiTextSnapshot[];
  images: WebXRRaythreeUiImageSnapshot[];
  surfaces?: WebXRRaythreeUiSurfaceSnapshot[];
  /** Renderer-side only: panels drawn into the depth buffer alone for surfaces promoted to quads. */
  depthOnlyPanels?: WebXRRaythreeUiPanelSnapshot[];
};

export type WebXRRaythreeTextUserData = {
  text: string;
  color: [number, number, number, number];
  fontSize: number;
  align: "left" | "center" | "right";
  anchorX: "left" | "center" | "right";
  /**
   * Which MSDF atlas the baked geometry's UVs index into. Text and icons share
   * one pipeline, so this is the only thing distinguishing a letter from a
   * glyph; the renderer keys its atlas cache on it.
   */
  font?: string;
  bounds: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  };
};

const DEFAULT_CLIPPING = new Float32Array([
  -1e6,
  -1e6,
  -1e6,
  -1e6,
  -1e6,
  -1e6,
  -1e6,
  -1e6,
  -1e6,
  -1e6,
  -1e6,
  -1e6,
  -1e6,
  -1e6,
  -1e6,
  -1e6,
]);
const matrixHelper = new THREE.Matrix4();
const instanceMatrixHelper = new THREE.Matrix4();
const dataBlock16 = new Float32Array(16);

type TextGeometrySource = VectorTextGeometrySource & {
  attributes?: {
    position?: { array: ArrayLike<number>; itemSize: number; version?: number };
    uv?: { array: ArrayLike<number>; itemSize: number; version?: number };
  };
  index?: { array: ArrayLike<number>; version?: number } | null;
};

type TextGeometryCacheEntry = {
  positionArray: ArrayLike<number>;
  positionVersion: number;
  uvArray: ArrayLike<number>;
  uvVersion: number;
  indexArray: ArrayLike<number>;
  indexVersion: number;
  snapshot: NonNullable<WebXRRaythreeUiTextSnapshot["geometry"]>;
};

/**
 * MSDF glyph buffers are effectively static between text/layout changes. Keep
 * their snapshot copy alive instead of cloning every glyph buffer every frame.
 * The WeakMap follows the Three geometry lifetime and cannot retain removed UI.
 */
const textGeometryCache = new WeakMap<object, TextGeometryCacheEntry>();
let nextTextGeometryId = 0;

function hasPanelDataAttributes(
  geometry:
    | {
      attributes?: Record<string, InstancedBufferAttribute | undefined>;
    }
    | null
    | undefined,
): boolean {
  if (geometry?.attributes == null) {
    return false;
  }
  const a = geometry.attributes;
  if (a.aData != null) {
    return true;
  }
  return a.aData0 != null && a.aData1 != null && a.aData2 != null && a.aData3 != null;
}

/** Only visible objects: the collector is not shown anything below a hidden one. */
export type CollectedWebXRRaythreeUi = {
  roots: Set<RootContext>;
  panelMeshes: Object3D[];
  textObjects: Object3D[];
  imageObjects: Object3D[];
};

export function createWebXRRaythreeUiCollector(): {
  collected: CollectedWebXRRaythreeUi;
  /**
   * Call for every visible object, parents first. `false` for what only the UI snapshot draws, which
   * the mesh lowerers would turn down one by one.
   */
  visit: (object: Object3D) => void | false;
} {
  const roots = new Set<RootContext>();
  const panelMeshes: Object3D[] = [];
  const textObjects: Object3D[] = [];
  const imageObjects: Object3D[] = [];
  return {
    collected: { roots, panelMeshes, textObjects, imageObjects },
    visit(object: Object3D) {
      if (object instanceof Component) {
        // Its root component came first and brought the root along.
        if (!(object.parent instanceof Component)) roots.add(object.root.peek());
        return false;
      }
      if (object instanceof InstancedPanelMesh) {
        panelMeshes.push(object);
        return false;
      }
      const ud = object.userData as {
        raythreeUiText?: unknown;
        raythreeUiImage?: unknown;
      } | undefined;
      if (ud != null) {
        if (ud.raythreeUiImage != null) imageObjects.push(object);
        if (ud.raythreeUiText != null) {
          textObjects.push(object);
          return false;
        }
      }
    },
  };
}

export function extractWebXRRaythreeUi(scene: THREE.Scene): WebXRRaythreeUiSnapshot {
  const { collected, visit } = createWebXRRaythreeUiCollector();
  scene.traverseVisible(visit);
  return extractWebXRRaythreeUiFromCollected(collected);
}

/** Per-root state for stable surface IDs, anchors, and content revision tracking. */
type SurfaceCacheState = {
  surfaceId: string;
  revision: number;
  contentKey: number;
  anchor?: RenderAnchor;
};
const uiSurfaceEpoch = Math.floor(Math.random() * 0xffff).toString(36);
let nextUiSurfaceSeq = 0;
const uiSurfaceCache = new WeakMap<Object3D, SurfaceCacheState>();

function readUikitRootInfo(
  rootCtx: unknown,
  fallbackComponent: Object3D,
): { root: Object3D; pixelWidth: number; pixelHeight: number } | null {
  const root = (rootCtx as { component?: Object3D } | null)?.component ?? fallbackComponent;
  const size = (root as unknown as { size?: { peek?: () => [number, number] | undefined } })
    .size?.peek?.();
  if (size == null || !(size[0] > 0) || !(size[1] > 0)) return null;
  return { root, pixelWidth: size[0], pixelHeight: size[1] };
}

/**
 * A 53-bit rolling hash of numbers and strings: change detection without building a string per
 * surface per frame (that was the scene worker's largest allocation).
 */
export class ContentHash {
  private h1 = 0x811c9dc5;
  private h2 = 0x01000193;
  private static readonly f64 = new Float64Array(1);
  private static readonly u32 = new Uint32Array(ContentHash.f64.buffer);

  reset(): this {
    this.h1 = 0x811c9dc5;
    this.h2 = 0x01000193;
    return this;
  }

  private mix(v: number): void {
    this.h1 = Math.imul(this.h1 ^ v, 0x85ebca6b);
    this.h1 ^= this.h1 >>> 13;
    this.h2 = Math.imul(this.h2 ^ v, 0xc2b2ae35);
    this.h2 ^= this.h2 >>> 16;
  }

  num(value: number | undefined): this {
    if (value === undefined) {
      this.mix(0x9e3779b9);
      return this;
    }
    ContentHash.f64[0] = value;
    this.mix(ContentHash.u32[0]!);
    this.mix(ContentHash.u32[1]!);
    return this;
  }

  str(value: string | undefined): this {
    if (value === undefined) {
      this.mix(0x7f4a7c15);
      return this;
    }
    this.mix(value.length);
    for (let i = 0; i < value.length; i++) this.mix(value.charCodeAt(i));
    return this;
  }

  value(): number {
    return (this.h1 >>> 0) * 0x200000 + (this.h2 >>> 11);
  }
}

const signatureHash = new ContentHash();
/** The clipping-plane entries a panel's content signature covers. */
const CLIP_SIGNATURE_INDICES = [0, 3, 4, 7, 8, 11, 12, 15] as const;

function surfaceContentSignature(
  rootIndex: number,
  panels: readonly WebXRRaythreeUiPanelSnapshot[],
  texts: readonly WebXRRaythreeUiTextSnapshot[],
  images: readonly WebXRRaythreeUiImageSnapshot[],
  textRendering: TextRenderingSettings | undefined,
  pixelWidth: number,
  pixelHeight: number,
  /** Where each drawable sits inside the root ({@link layoutKeyInRoot}): a layout change redraws. */
  layout = 0,
): { key: number; depthPanelIndex?: number; hasShader: boolean } {
  const h = signatureHash.reset().num(pixelWidth).num(pixelHeight).num(layout);
  if (textRendering) {
    h.str(textRendering.renderer).str(textRendering.panoramaFilter)
      .num(textRendering.glyphCoverageExponent).num(textRendering.glyphWeightPixels)
      .num(textRendering.glyphAaWidth);
  }
  let bestDepthIndex: number | undefined;
  let bestDepthArea = 0;
  let panelCount = 0;
  for (let i = 0; i < panels.length; i++) {
    const p = panels[i]!;
    if (p.rootIndex !== rootIndex) continue;
    panelCount++;
    const opacity = p.data[UI_PANEL_DATA.OPACITY] ?? 0;
    if (opacity >= UI_DEPTH_STAND_IN_MIN_OPACITY) {
      const area = Number(p.data[UI_PANEL_DATA.WIDTH_PX] ?? 0) *
        Number(p.data[UI_PANEL_DATA.HEIGHT_PX] ?? 0);
      if (area > bestDepthArea) {
        bestDepthArea = area;
        bestDepthIndex = i;
      }
    }
    // `data` and `clipping` buffers are immutable per content version; panel order + data identity
    // capture every visual/clipping edit while ignoring pure tracking-pose updates.
    h.num(1).num(p.instanceIndex).num(p.renderOrder).num(p.data[UI_PANEL_DATA.OPACITY])
      .num(p.data[UI_PANEL_DATA.COLOR_R]).num(p.data[UI_PANEL_DATA.COLOR_G])
      .num(p.data[UI_PANEL_DATA.COLOR_B]).num(p.data[UI_PANEL_DATA.BORDER_RADIUS_PACKED])
      .num(p.data[UI_PANEL_DATA.BORDER_OPACITY]).num(p.data[UI_PANEL_DATA.WIDTH_PX])
      .num(p.data[UI_PANEL_DATA.HEIGHT_PX]);
    for (let c = 0; c < CLIP_SIGNATURE_INDICES.length; c++) {
      h.num(p.clipping[CLIP_SIGNATURE_INDICES[c]!]);
    }
  }
  let textCount = 0;
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i]!;
    if (t.rootIndex !== rootIndex) continue;
    textCount++;
    h.num(2).str(t.text).num(t.fontSize).str(t.font);
    for (let c = 0; c < t.color.length; c++) h.num(t.color[c]);
    h.num(t.geometry?.id ?? 0).num(t.geometry?.revision ?? t.geometry?.version ?? 0);
  }
  let hasShader = false;
  let imageCount = 0;
  for (let i = 0; i < images.length; i++) {
    const img = images[i]!;
    if (img.rootIndex !== rootIndex) continue;
    imageCount++;
    if (img.shader) hasShader = true;
    h.num(3);
    if (typeof img.texture === "number") h.num(img.texture);
    else h.str(String(img.texture));
    h.str(img.shader).num(img.width).num(img.height).num(img.opacity ?? 1).str(img.fit);
    h.num(img.focus?.length ?? -1);
    for (const v of img.focus ?? []) h.num(v);
    h.num(img.borderRadius?.length ?? -1);
    for (const v of img.borderRadius ?? []) h.num(v);
  }
  h.num(panelCount).num(textCount).num(imageCount);
  return {
    key: h.value(),
    depthPanelIndex: bestDepthIndex,
    hasShader,
  };
}

export function extractWebXRRaythreeUiFromCollected(
  collected: CollectedWebXRRaythreeUi,
): WebXRRaythreeUiSnapshot {
  const snapshot: WebXRRaythreeUiSnapshot = {
    textRendering: getTextRenderingSettings(),
    panels: [],
    texts: [],
    images: [],
  };

  // Every drawable is tagged with the uikit root it belongs to, so the renderer
  // can sort roots back-to-front. Indices are assigned here rather than derived
  // later because this is the only place the root -> object relationship exists.
  const rootIndices = new Map<unknown, number>();
  const rootIndexFor = (rootCtx: unknown): number => {
    let index = rootIndices.get(rootCtx);
    if (index === undefined) {
      index = rootIndices.size;
      rootIndices.set(rootCtx, index);
    }
    return index;
  };

  // Record each root that has at least one visible drawable.
  const visibleRoots = new Map<number, { root: Object3D; pixelWidth: number; pixelHeight: number }>();
  const noteVisibleRoot = (rootCtx: unknown, rootIndex: number, component: Object3D) => {
    if (visibleRoots.has(rootIndex)) return;
    const info = readUikitRootInfo(rootCtx, component);
    if (info) visibleRoots.set(rootIndex, info);
  };

  const { roots, panelMeshes, textObjects, imageObjects } = collected;
  // Per root: where its drawables sit (see `surfaceContentSignature`'s `layout`).
  const layouts = new Map<number, LayoutSum>();
  const layoutSum = (rootIndex: number) => {
    let sum = layouts.get(rootIndex);
    if (!sum) {
      sum = layoutSumPool[rootIndex] ??= new LayoutSum();
      layouts.set(rootIndex, sum.reset());
    }
    return sum;
  };
  const layoutOf = (object: Object3D, rootIndex: number) => {
    if (visibleRoots.has(rootIndex)) layoutSum(rootIndex).add(layoutKeyInRoot(object));
  };

  for (const rootCtx of roots) {
    rootIndexFor(rootCtx);
  }
  for (let i = 0; i < panelMeshes.length; i++) {
    const mesh = panelMeshes[i]!;
    const rootIndex = resolveRootIndex(mesh, rootIndexFor, noteVisibleRoot);
    layoutOf(mesh, rootIndex);
    maybeCollectPanels(mesh, snapshot.panels, rootIndex, layoutSum(rootIndex));
  }

  for (let i = 0; i < textObjects.length; i++) {
    const object = textObjects[i]!;
    const rootIndex = resolveRootIndex(object, rootIndexFor, noteVisibleRoot);
    layoutOf(object, rootIndex);
    maybeCollectText(object, snapshot.texts, rootIndex);
  }
  for (let i = 0; i < imageObjects.length; i++) {
    const object = imageObjects[i]!;
    const rootIndex = resolveRootIndex(object, rootIndexFor, noteVisibleRoot);
    layoutOf(object, rootIndex);
    maybeCollectImage(object, snapshot.images, rootIndex);
  }

  if (visibleRoots.size > 0) {
    const surfaces: WebXRRaythreeUiSurfaceSnapshot[] = [];
    for (const [rootIndex, { root, pixelWidth, pixelHeight }] of visibleRoots) {
      const renderProps = resolvePetplayRenderProps(root);
      let cache = uiSurfaceCache.get(root);
      if (!cache) {
        const surfaceId = renderProps?.overlayKey ?? `ui-${uiSurfaceEpoch}-${++nextUiSurfaceSeq}`;
        cache = { surfaceId, revision: 0, contentKey: -1 };
        uiSurfaceCache.set(root, cache);
      } else if (renderProps?.overlayKey && cache.surfaceId !== renderProps.overlayKey) {
        cache.surfaceId = renderProps.overlayKey;
      }
      const sig = surfaceContentSignature(
        rootIndex,
        snapshot.panels,
        snapshot.texts,
        snapshot.images,
        snapshot.textRendering,
        pixelWidth,
        pixelHeight,
        layouts.get(rootIndex)?.value,
      );
      if (sig.key !== cache.contentKey) {
        cache.contentKey = sig.key;
        cache.revision++;
      }
      const world = root.matrixWorld.elements;
      const anchor = captureRenderAnchor(root, world, undefined, cache.anchor);
      cache.anchor = anchor;
      surfaces.push({
        surfaceId: cache.surfaceId,
        rootIndex,
        worldMatrix: new Float32Array(world),
        pixelWidth,
        pixelHeight,
        contentRevision: cache.revision,
        ...(sig.depthPanelIndex !== undefined ? { depthPanelIndex: sig.depthPanelIndex } : {}),
        ...(renderProps?.nativeOverlay === false ? { nativeOverlay: false } : {}),
        ...(renderProps?.dynamicOverlay === true || sig.hasShader ? { dynamicOverlay: true } : {}),
        ...(renderProps?.stereoOverlay === true ? { stereoOverlay: true } : {}),
        ...(renderProps?.singleSided === true ? { singleSided: true } : {}),
        ...(renderProps?.sortOrder ? { sortOrder: renderProps.sortOrder } : {}),
        ...(anchor ? { renderAnchor: anchor } : {}),
      });
    }
    snapshot.surfaces = surfaces;
  }

  return snapshot;
}

type PanelCacheEntry = {
  snapshot: WebXRRaythreeUiPanelSnapshot;
  /** Object world matrix, instance matrix, data and clipping the snapshot was built from. */
  inputs: Float64Array;
};

/**
 * Last frame's snapshot per panel instance. Most UI is static between frames, and rebuilding every
 * panel's typed arrays each frame was most of the scene worker's garbage, driving a major GC
 * about every 11 s. Snapshots are never mutated after they are pushed: a changed panel gets a new
 * one, so consumers can still treat the same object as the same content.
 */
const panelSnapshotCache = new WeakMap<Object3D, (PanelCacheEntry | undefined)[]>();
const panelInputs = new Float64Array(64);

function samePanelInputs(entry: PanelCacheEntry | undefined): entry is PanelCacheEntry {
  if (entry == null) return false;
  const inputs = entry.inputs;
  for (let i = 0; i < 64; i++) if (inputs[i] !== panelInputs[i]) return false;
  return true;
}

function samePanelInputsRange(entry: PanelCacheEntry, start: number, end: number): boolean {
  const inputs = entry.inputs;
  for (let i = start; i < end; i++) if (inputs[i] !== panelInputs[i]) return false;
  return true;
}

function sameOrderInfo(
  left: WebXRRaythreeUiOrderInfo | undefined,
  right: WebXRRaythreeUiOrderInfo | undefined,
): boolean {
  if (left == null || right == null) return left === right;
  return left.majorIndex === right.majorIndex && left.minorIndex === right.minorIndex &&
    left.elementType === right.elementType && left.patchIndex === right.patchIndex;
}

const LAYOUT_WEIGHTS = new Float64Array(64);
for (let i = 0; i < 64; i++) LAYOUT_WEIGHTS[i] = 1 + Math.sin(i * 12.9898 + 3) * 0.5;

/**
 * A root's layout as a weighted float sum of where its drawables sit (see
 * {@link surfaceContentSignature}'s `layout`): any move changes it, short of float resolution.
 */
class LayoutSum {
  value = 0;
  private n = 0;

  reset(): this {
    this.value = 0;
    this.n = 0;
    return this;
  }

  add(x: number): void {
    this.value += x * LAYOUT_WEIGHTS[this.n++ & 63]!;
  }
}

/** Reused per root index by {@link extractWebXRRaythreeUiFromCollected}. */
const layoutSumPool: LayoutSum[] = [];

/**
 * A drawable's placement inside its uikit root, folded from the local transforms on the way up:
 * exact, so it changes only when the layout does, never with tracking. It stops at the first uikit
 * component, which places its children by its layout and ignores its own local transform.
 */
function layoutKeyInRoot(object: Object3D): number {
  let sum = 0;
  for (
    let o: Object3D | null = object;
    o != null && !(o instanceof Component);
    o = o.parent
  ) {
    const p = o.position, q = o.quaternion, k = o.scale;
    sum = sum * 1.6180339887 + p.x * 1.1 + p.y * 1.3 + p.z * 1.7 + q.x * 2.3 + q.y * 2.9 +
      q.z * 3.1 + k.x * 3.7 + k.y * 4.1 + k.z * 4.3;
  }
  return sum;
}

function maybeCollectPanels(
  object: Object3D,
  target: WebXRRaythreeUiPanelSnapshot[],
  rootIndex: number,
  /** Gets each live instance's layout (root-local matrix offset and scale) added. */
  layoutSum?: LayoutSum,
): void {
  const count = readPanelInstanceCount(object);
  if (count <= 0) {
    return;
  }

  const geometry = (object as Object3D & {
    geometry?: {
      attributes?: Record<string, InstancedBufferAttribute | undefined>;
    };
  }).geometry;
  const material = (object as Object3D & {
    material?: Material & { depthTest?: boolean; depthWrite?: boolean };
    renderOrder?: number;
  }).material;
  const instanceMatrix = geometry?.attributes?.instanceMatrix ??
    (object as Object3D & { instanceMatrix?: InstancedBufferAttribute }).instanceMatrix;
  if (instanceMatrix == null || !hasPanelDataAttributes(geometry)) {
    return;
  }

  const instanceClipping = geometry?.attributes?.aClipping;
  const renderOrder = Number((object as Object3D & { renderOrder?: number }).renderOrder ?? 0);
  const depthTest = material?.depthTest ?? true;
  const depthWrite = material?.depthWrite ?? false;
  const orderInfo = readOrderInfo(object);

  // Hot path: runs per live instance per frame. Prefetch the backing arrays
  // once and index them directly instead of re-resolving attributes and
  // allocating a subarray view per instance.
  const instanceArray = instanceMatrix.array as unknown as ArrayLike<number>;
  const aData0Arr = geometry?.attributes?.aData0?.array as unknown as ArrayLike<number> | undefined;
  const aData1Arr = geometry?.attributes?.aData1?.array as unknown as ArrayLike<number> | undefined;
  const aData2Arr = geometry?.attributes?.aData2?.array as unknown as ArrayLike<number> | undefined;
  const aData3Arr = geometry?.attributes?.aData3?.array as unknown as ArrayLike<number> | undefined;
  const aDataMergedArr =
    (aData0Arr == null || aData1Arr == null || aData2Arr == null || aData3Arr == null)
      ? geometry?.attributes?.aData?.array as unknown as ArrayLike<number> | undefined
      : undefined;
  const hasSplitData = aData0Arr != null && aData1Arr != null && aData2Arr != null &&
    aData3Arr != null;
  let cache = panelSnapshotCache.get(object);
  if (cache == null) panelSnapshotCache.set(object, cache = []);
  const clippingArray = instanceClipping?.array as unknown as ArrayLike<number> | undefined;
  for (let index = 0; index < count; index++) {
    const matrixOffset = index * 16;
    const dataOffset = index * 16;
    // Freed uikit panel slots are cleared to an all-zero matrix; drawing them (and tinting) causes white smears.
    let localAbs = 0;
    for (let j = 0; j < 16; j++) {
      const v = instanceArray[matrixOffset + j]!;
      localAbs += v < 0 ? -v : v;
    }
    if (localAbs < 1e-4) {
      continue;
    }
    if (layoutSum) {
      layoutSum.add(instanceArray[matrixOffset]!);
      layoutSum.add(instanceArray[matrixOffset + 5]!);
      layoutSum.add(instanceArray[matrixOffset + 12]!);
      layoutSum.add(instanceArray[matrixOffset + 13]!);
      layoutSum.add(instanceArray[matrixOffset + 14]!);
    }
    let hasData = false;
    if (hasSplitData) {
      const o = index * 4;
      if (
        o + 4 <= aData0Arr!.length && o + 4 <= aData1Arr!.length && o + 4 <= aData2Arr!.length &&
        o + 4 <= aData3Arr!.length
      ) {
        for (let k = 0; k < 4; k++) {
          dataBlock16[k] = aData0Arr![o + k]!;
          dataBlock16[4 + k] = aData1Arr![o + k]!;
          dataBlock16[8 + k] = aData2Arr![o + k]!;
          dataBlock16[12 + k] = aData3Arr![o + k]!;
        }
        hasData = true;
      }
    } else if (aDataMergedArr != null) {
      const o = index * 16;
      if (o + 16 <= aDataMergedArr.length) {
        for (let k = 0; k < 16; k++) {
          dataBlock16[k] = aDataMergedArr[o + k]!;
        }
        hasData = true;
      }
    }
    if (!hasData) {
      continue;
    }
    const world = object.matrixWorld.elements;
    for (let k = 0; k < 16; k++) {
      panelInputs[k] = world[k]!;
      panelInputs[16 + k] = instanceArray[matrixOffset + k]!;
      panelInputs[32 + k] = dataBlock16[k]!;
      panelInputs[48 + k] = clippingArray == null
        ? DEFAULT_CLIPPING[k]!
        : clippingArray[dataOffset + k]!;
    }
    let entry = cache[index];
    const staticMatch = entry != null &&
      entry.snapshot.rootIndex === rootIndex &&
      entry.snapshot.renderOrder === renderOrder &&
      entry.snapshot.depthTest === depthTest &&
      entry.snapshot.depthWrite === depthWrite &&
      sameOrderInfo(entry.snapshot.orderInfo, orderInfo);
    if (staticMatch && samePanelInputs(entry)) {
      // Tracking can change under an unchanged panel (attached to a hand, a grab starting).
      const anchor = captureRenderAnchor(
        object,
        entry!.snapshot.worldMatrix,
        instanceArray,
        entry!.snapshot.renderAnchor,
        matrixOffset,
      );
      if (anchor !== entry!.snapshot.renderAnchor) {
        entry!.snapshot = { ...entry!.snapshot, renderAnchor: anchor };
      }
    } else if (
      staticMatch && entry!.snapshot.renderAnchor != null &&
      samePanelInputsRange(entry!, 16, 64)
    ) {
      // Anchored panel moved with its hand/grab while content and clipping stayed identical.
      // When the anchor itself is unchanged (same localMatrix), update worldMatrix in place
      // (matching `maybeCollectText`) so moving hands don't churn Float32Arrays every frame.
      matrixHelper.copy(object.matrixWorld);
      instanceMatrixHelper.fromArray(
        instanceMatrix.array as unknown as number[],
        matrixOffset,
      );
      matrixHelper.multiply(instanceMatrixHelper);
      const anchor = captureRenderAnchor(
        object,
        matrixHelper.elements,
        instanceArray,
        entry!.snapshot.renderAnchor,
        matrixOffset,
      );
      for (let k = 0; k < 16; k++) entry!.inputs[k] = panelInputs[k]!;
      if (anchor === entry!.snapshot.renderAnchor) {
        entry!.snapshot.worldMatrix.set(matrixHelper.elements);
      } else {
        entry!.snapshot = {
          ...entry!.snapshot,
          worldMatrix: new Float32Array(matrixHelper.elements),
          renderAnchor: anchor,
        };
      }
    } else {
      matrixHelper.copy(object.matrixWorld);
      instanceMatrixHelper.fromArray(
        instanceMatrix.array as unknown as number[],
        matrixOffset,
      );
      matrixHelper.multiply(instanceMatrixHelper);
      const worldMatrix = new Float32Array(matrixHelper.elements);
      entry = {
        inputs: panelInputs.slice(),
        snapshot: {
          worldMatrix,
          // Owned copies: the pooled scratch is shared by every panel.
          data: new Float32Array(dataBlock16),
          clipping: clippingArray == null
            ? new Float32Array(DEFAULT_CLIPPING)
            : new Float32Array(panelInputs.subarray(48, 64)),
          instanceIndex: index,
          rootIndex,
          renderOrder,
          depthTest,
          depthWrite,
          orderInfo,
          renderAnchor: captureRenderAnchor(
            object,
            worldMatrix,
            instanceArray,
            entry?.snapshot.renderAnchor,
            matrixOffset,
          ),
        },
      };
      cache[index] = entry;
    }
    target.push(entry!.snapshot);
  }
  if (cache.length > count) cache.length = count;
}

/**
 * Index of the uikit root owning `object`, or -1 when it belongs to none.
 *
 * A root registered here but not by the panel pass still gets a stable index —
 * a root can legitimately have text and no panels.
 */
function resolveRootIndex(
  object: Object3D,
  rootIndexFor: (rootCtx: unknown) => number,
  onRoot?: (rootCtx: unknown, rootIndex: number, component: Object3D) => void,
): number {
  let current: Object3D | null = object;
  while (current != null) {
    if (current instanceof Component) {
      const rootCtx = (current as unknown as { root: { value: unknown } }).root.value;
      const rootIndex = rootIndexFor(rootCtx);
      onRoot?.(rootCtx, rootIndex, current);
      return rootIndex;
    }
    current = current.parent;
  }
  return -1;
}

const imageSnapshotCache = new WeakMap<Object3D, {
  snapshot: WebXRRaythreeUiImageSnapshot;
  metadata: WebXRRaythreeUiImageUserData;
  world: Float64Array;
}>();

function maybeCollectImage(
  object: Object3D,
  target: WebXRRaythreeUiImageSnapshot[],
  rootIndex: number,
): void {
  const metadata = (object.userData as {
    raythreeUiImage?: WebXRRaythreeUiImageUserData;
  } | undefined)?.raythreeUiImage;
  if (metadata == null || metadata.width <= 0 || metadata.height <= 0) {
    return;
  }
  const world = object.matrixWorld.elements;
  const orderInfo = readOrderInfo(object);
  const renderOrder = Number(
    (object as Object3D & { renderOrder?: number }).renderOrder ?? 0,
  );
  const cached = imageSnapshotCache.get(object);
  const metaMatch = cached != null && cached.metadata === metadata &&
    cached.snapshot.rootIndex === rootIndex &&
    cached.snapshot.renderOrder === renderOrder &&
    sameOrderInfo(cached.snapshot.orderInfo, orderInfo);
  if (metaMatch && sameWorld(world, cached!.world)) {
    const anchor = captureRenderAnchor(
      object,
      world,
      undefined,
      cached!.snapshot.renderAnchor,
    );
    if (anchor !== cached!.snapshot.renderAnchor) {
      cached!.snapshot = { ...cached!.snapshot, renderAnchor: anchor };
    }
    target.push(cached!.snapshot);
    return;
  }
  if (metaMatch && cached!.snapshot.renderAnchor != null) {
    const anchor = captureRenderAnchor(
      object,
      world,
      undefined,
      cached!.snapshot.renderAnchor,
    );
    if (anchor === cached!.snapshot.renderAnchor) {
      cached!.world.set(world);
      cached!.snapshot.worldMatrix.set(world);
      target.push(cached!.snapshot);
      return;
    }
  }
  const snapshot: WebXRRaythreeUiImageSnapshot = {
    ...metadata,
    worldMatrix: new Float32Array(world),
    renderAnchor: captureRenderAnchor(object, world, undefined, cached?.snapshot.renderAnchor),
    orderInfo,
    renderOrder,
    rootIndex,
  };
  imageSnapshotCache.set(object, { snapshot, metadata, world: new Float64Array(world) });
  target.push(snapshot);
}

function maybeCollectText(
  object: Object3D,
  target: WebXRRaythreeUiTextSnapshot[],
  rootIndex: number,
): void {
  const metadata = (object.userData as {
    raythreeUiText?: WebXRRaythreeTextUserData;
  } | undefined)?.raythreeUiText;
  if (metadata == null) {
    return;
  }
  const meshGeometry = (object as Object3D & { geometry?: TextGeometrySource }).geometry;
  let geometry: WebXRRaythreeUiTextSnapshot["geometry"];
  const positionAttr = meshGeometry?.attributes?.position;
  const uvAttr = meshGeometry?.attributes?.uv;
  const indexAttr = meshGeometry?.index;
  if (
    meshGeometry != null && positionAttr != null && uvAttr != null && indexAttr != null
  ) {
    geometry = getTextGeometrySnapshot(meshGeometry, positionAttr, uvAttr, indexAttr);
  }
  // Reuse last frame's snapshot while nothing it was built from changed; see panelSnapshotCache.
  const world = object.matrixWorld.elements;
  const cached = textSnapshotCache.get(object);
  const container = textContainer(object);
  const clip = container?.clippingRect?.peek();
  const textMetaMatch = cached != null && cached.metadata === metadata && cached.clip === clip &&
    cached.geometry === geometry &&
    cached.snapshot.rootIndex === rootIndex && cached.snapshot.text === metadata.text &&
    cached.snapshot.color === metadata.color && cached.snapshot.fontSize === metadata.fontSize &&
    cached.snapshot.align === metadata.align && cached.snapshot.anchorX === metadata.anchorX &&
    cached.snapshot.font === metadata.font && cached.snapshot.bounds === metadata.bounds;
  if (textMetaMatch && sameWorld(world, cached!.world)) {
    const anchor = captureRenderAnchor(
      object,
      world,
      undefined,
      cached!.snapshot.renderAnchor,
    );
    if (anchor !== cached!.snapshot.renderAnchor) {
      cached!.snapshot = { ...cached!.snapshot, renderAnchor: anchor };
    }
    target.push(cached!.snapshot);
    return;
  }
  if (textMetaMatch && cached!.snapshot.renderAnchor != null) {
    const anchor = captureRenderAnchor(
      object,
      world,
      undefined,
      cached!.snapshot.renderAnchor,
    );
    if (anchor === cached!.snapshot.renderAnchor) {
      cached!.world.set(world);
      cached!.snapshot.worldMatrix.set(world);
      if (clip) cached!.snapshot.clipping!.set(worldClipping(clip, container!));
      target.push(cached!.snapshot);
      return;
    }
  }
  const snapshot: WebXRRaythreeUiTextSnapshot = {
    worldMatrix: new Float32Array(world),
    renderAnchor: captureRenderAnchor(object, world, undefined, cached?.snapshot.renderAnchor),
    text: metadata.text,
    color: metadata.color,
    fontSize: metadata.fontSize,
    align: metadata.align,
    anchorX: metadata.anchorX,
    font: metadata.font,
    rootIndex,
    ...(clip ? { clipping: worldClipping(clip, container!) } : {}),
    bounds: metadata.bounds,
    geometry,
  };
  textSnapshotCache.set(object, { snapshot, metadata, geometry, clip, world: new Float64Array(world) });
  target.push(snapshot);
}

/** What text needs of the uikit container around its `Content`. */
type ClippingContainer = {
  /** In the space of the root component's parent; a new object whenever it changes. */
  clippingRect?: { peek(): { planes: THREE.Plane[] } | undefined };
  root?: { peek(): { component?: Object3D } };
};

function textContainer(object: Object3D): ClippingContainer | undefined {
  for (let o: Object3D | null = object.parent; o; o = o.parent) {
    const parent = (o as Object3D & { parentContainer?: { peek(): ClippingContainer | undefined } }).parentContainer;
    if (parent) return parent.peek();
  }
  return undefined;
}

const clipPlaneHelper = new THREE.Plane();
function worldClipping({ planes }: { planes: THREE.Plane[] }, container: ClippingContainer): Float32Array {
  const rootWorld = container.root?.peek().component?.parent?.matrixWorld;
  const out = new Float32Array(16);
  planes.forEach((plane, i) => {
    clipPlaneHelper.copy(plane);
    if (rootWorld) clipPlaneHelper.applyMatrix4(rootWorld);
    clipPlaneHelper.normal.toArray(out, i * 4);
    out[i * 4 + 3] = clipPlaneHelper.constant;
  });
  return out;
}

function sameWorld(world: ArrayLike<number>, saved: Float64Array): boolean {
  for (let i = 0; i < 16; i++) if (world[i] !== saved[i]) return false;
  return true;
}

const textSnapshotCache = new WeakMap<Object3D, {
  snapshot: WebXRRaythreeUiTextSnapshot;
  metadata: WebXRRaythreeTextUserData;
  geometry: WebXRRaythreeUiTextSnapshot["geometry"];
  clip: { planes: THREE.Plane[] } | undefined;
  world: Float64Array;
}>();

function getTextGeometrySnapshot(
  source: TextGeometrySource,
  positionAttr: NonNullable<NonNullable<TextGeometrySource["attributes"]>["position"]>,
  uvAttr: NonNullable<NonNullable<TextGeometrySource["attributes"]>["uv"]>,
  indexAttr: NonNullable<TextGeometrySource["index"]>,
): NonNullable<WebXRRaythreeUiTextSnapshot["geometry"]> {
  const positionVersion = Number(positionAttr.version ?? 0);
  const uvVersion = Number(uvAttr.version ?? 0);
  const indexVersion = Number(indexAttr.version ?? 0);
  const cached = textGeometryCache.get(source);
  if (
    cached != null && cached.positionArray === positionAttr.array &&
    cached.positionVersion === positionVersion && cached.uvArray === uvAttr.array &&
    cached.uvVersion === uvVersion && cached.indexArray === indexAttr.array &&
    cached.indexVersion === indexVersion
  ) {
    return cached.snapshot;
  }

  const rawIndices = indexAttr.array;
  const indices = rawIndices instanceof Uint16Array
    ? rawIndices.slice()
    : rawIndices instanceof Uint32Array
    ? rawIndices.slice()
    : new Uint32Array(Array.from(rawIndices));
  const snapshot = {
    vectorGlyphs: captureVectorTextGlyphs(source),
    id: cached?.snapshot.id ?? ++nextTextGeometryId,
    revision: (cached?.snapshot.revision ?? 0) + 1,
    positions: positionAttr.array instanceof Float32Array
      ? positionAttr.array.slice()
      : Float32Array.from(positionAttr.array),
    uvs: uvAttr.array instanceof Float32Array
      ? uvAttr.array.slice()
      : Float32Array.from(uvAttr.array),
    indices,
    version: positionVersion + uvVersion + indexVersion,
  };
  textGeometryCache.set(source, {
    positionArray: positionAttr.array,
    positionVersion,
    uvArray: uvAttr.array,
    uvVersion,
    indexArray: indexAttr.array,
    indexVersion,
    snapshot,
  });
  return snapshot;
}

function readPanelInstanceCount(object: Object3D): number {
  const candidate = object as Object3D & {
    count?: number;
    geometry?: {
      attributes?: Record<string, InstancedBufferAttribute | undefined>;
    };
  };
  if (
    !hasPanelDataAttributes(candidate.geometry) ||
    candidate.geometry?.attributes?.aClipping == null
  ) {
    return 0;
  }
  return Math.max(0, Number(candidate.count ?? 0));
}

function readOrderInfo(object: Object3D): WebXRRaythreeUiOrderInfo | undefined {
  const signal = (object as Object3D & {
    [orderInfoKey]?: { value?: OrderInfo | undefined };
  })[orderInfoKey];
  const value = signal?.value;
  if (value == null) {
    return undefined;
  }
  return {
    majorIndex: value.majorIndex,
    minorIndex: value.minorIndex,
    elementType: value.elementType,
    patchIndex: value.patchIndex,
  };
}
