/**
 * Coarse surface-quad ray arbiter for multi-source Raythree IR multiplexing.
 *
 * Runs in `overlayRenderOwner` right after `resolveRenderAnchors`, using the fresh
 * vsync controller rays (`left-ray`, `right-ray`) and the re-posed `ui.surfaces`. Picks
 * the nearest winning `sourceId` per hand in < 5 us (zero per-quad allocations), enforces
 * grab-lock persistence during drags, and reports focus transitions so unhovered secondary
 * UI actors can sleep at 0 Hz.
 */
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";
import type { Anchored, RenderAnchor, RenderAnchors } from "./overlayRenderTracking.ts";
import type { PetplayRenderProps } from "./renderProps.ts";
import { DEFAULT_OVERLAY_SOURCE_ID } from "./overlaySceneMerge.ts";

export type ArbiterHand = "left" | "right";

export type CursorPlane = readonly [number, number, number, number, number, number];

export type RayQuadHit = {
  sourceId: string;
  surfaceId: string;
  distance: number;
  u: number;
  v: number;
  cursorPlane: CursorPlane;
};

export type HandFocusState = {
  hand: ArbiterHand;
  sourceId: string | null;
  surfaceId: string | null;
  distance: number;
  cursorPlane: CursorPlane | null;
  lockedSourceId: string | null;
  /**
   * While the hand points at webxr's UI: how far the nearest surface of another actor is, behind it.
   * webxr's `pointerSurfaces.ts` lets nothing behind that take the ray.
   */
  otherActorBehind: number | null;
};

export type RayFocusChange = {
  hand: ArbiterHand;
  prevSourceId: string | null;
  nextSourceId: string | null;
  surfaceId: string | null;
  distance: number;
  cursorPlane: CursorPlane | null;
  otherActorBehind: number | null;
};

/** Scratch output for zero-alloc ray-vs-quad intersection. */
type ScratchHit = {
  distance: number;
  u: number;
  v: number;
  px: number;
  py: number;
  pz: number;
  nx: number;
  ny: number;
  nz: number;
};

const scratchHit: ScratchHit = {
  distance: Infinity,
  u: 0,
  v: 0,
  px: 0,
  py: 0,
  pz: 0,
  nx: 0,
  ny: 0,
  nz: 1,
};

/**
 * Intersects a WebXR target ray (column-major 4x4 matrix; origin at col 3, forward = -col 2)
 * against a local quad `[-halfW..+halfW] x [-halfH..+halfH]` on `z = 0` transformed by
 * `quadWorldMatrix` (column-major 4x4). Writes into `out` and returns `true` on hit.
 */
export function intersectRayWithQuad(
  rayMatrix: ArrayLike<number>,
  quadWorldMatrix: ArrayLike<number>,
  halfW: number,
  halfH: number,
  singleSided: boolean,
  maxDistance: number,
  out: ScratchHit,
): boolean {
  const ox = rayMatrix[12]!;
  const oy = rayMatrix[13]!;
  const oz = rayMatrix[14]!;

  // Forward direction is -Z column of the ray pose matrix.
  let dx = -rayMatrix[8]!;
  let dy = -rayMatrix[9]!;
  let dz = -rayMatrix[10]!;
  const dLen = Math.hypot(dx, dy, dz);
  if (dLen < 1e-8) return false;
  dx /= dLen;
  dy /= dLen;
  dz /= dLen;

  // Quad basis vectors (world-space X and Y axes of the unit quad) and center.
  const ux = quadWorldMatrix[0]!;
  const uy = quadWorldMatrix[1]!;
  const uz = quadWorldMatrix[2]!;
  const vx = quadWorldMatrix[4]!;
  const vy = quadWorldMatrix[5]!;
  const vz = quadWorldMatrix[6]!;
  const cx = quadWorldMatrix[12]!;
  const cy = quadWorldMatrix[13]!;
  const cz = quadWorldMatrix[14]!;

  const uLenSq = ux * ux + uy * uy + uz * uz;
  const vLenSq = vx * vx + vy * vy + vz * vz;
  if (uLenSq < 1e-12 || vLenSq < 1e-12) return false;

  // Plane normal = normalize(u x v) (points along quad +Z).
  let nx = uy * vz - uz * vy;
  let ny = uz * vx - ux * vz;
  let nz = ux * vy - uy * vx;
  const nLen = Math.hypot(nx, ny, nz);
  if (nLen < 1e-12) return false;
  nx /= nLen;
  ny /= nLen;
  nz /= nLen;

  const denom = dx * nx + dy * ny + dz * nz;
  if (Math.abs(denom) < 1e-6) return false;
  // Front-facing (+Z) hits have ray traveling opposite to +Z normal (denom < 0).
  if (singleSided && denom >= 0) return false;

  const t = ((cx - ox) * nx + (cy - oy) * ny + (cz - oz) * nz) / denom;
  if (t <= 0 || t >= maxDistance) return false;

  const px = ox + dx * t;
  const py = oy + dy * t;
  const pz = oz + dz * t;
  const rx = px - cx;
  const ry = py - cy;
  const rz = pz - cz;

  const u = (rx * ux + ry * uy + rz * uz) / uLenSq;
  if (u < -halfW || u > halfW) return false;
  const v = (rx * vx + ry * vy + rz * vz) / vLenSq;
  if (v < -halfH || v > halfH) return false;

  out.distance = t;
  out.u = u;
  out.v = v;
  out.px = px;
  out.py = py;
  out.pz = pz;
  // Flip normal if hit from the back side so cursorPlane always faces the ray.
  if (denom > 0) {
    out.nx = -nx;
    out.ny = -ny;
    out.nz = -nz;
  } else {
    out.nx = nx;
    out.ny = ny;
    out.nz = nz;
  }
  return true;
}

/**
 * Intersects a WebXR target ray with the box `min..max` in the space of `world` (column-major 4x4
 * with orthogonal axes), like {@link intersectRayWithQuad}. From inside the box the hit is at the
 * ray's origin, facing back along it: a hand in the box points at it.
 */
export function intersectRayWithBox(
  ray: ArrayLike<number>,
  world: ArrayLike<number>,
  min: ArrayLike<number>,
  max: ArrayLike<number>,
  maxDistance: number,
  out: ScratchHit,
): boolean {
  const length = Math.hypot(ray[8]!, ray[9]!, ray[10]!);
  if (length < 1e-8) return false;
  const dx = -ray[8]! / length, dy = -ray[9]! / length, dz = -ray[10]! / length;
  const rx = ray[12]! - world[12]!, ry = ray[13]! - world[13]!, rz = ray[14]! - world[14]!;
  let near = -Infinity, far = Infinity, axis = 0, side = 1;
  for (let a = 0; a < 3; a++) {
    const x = world[a * 4]!, y = world[a * 4 + 1]!, z = world[a * 4 + 2]!;
    const sizeSq = x * x + y * y + z * z;
    if (sizeSq < 1e-12) return false;
    const origin = (rx * x + ry * y + rz * z) / sizeSq;
    const speed = (dx * x + dy * y + dz * z) / sizeSq;
    if (Math.abs(speed) < 1e-9) {
      if (origin < min[a]! || origin > max[a]!) return false;
      continue;
    }
    const toMin = (min[a]! - origin) / speed, toMax = (max[a]! - origin) / speed;
    const enter = Math.min(toMin, toMax);
    if (enter > near) {
      near = enter;
      axis = a;
      side = speed > 0 ? -1 : 1;
    }
    far = Math.min(far, Math.max(toMin, toMax));
  }
  if (near > far || far <= 0) return false;
  const inside = near <= 0;
  const t = inside ? 0 : near;
  if (t >= maxDistance) return false;
  out.distance = t;
  out.u = out.v = 0;
  out.px = ray[12]! + dx * t;
  out.py = ray[13]! + dy * t;
  out.pz = ray[14]! + dz * t;
  if (inside) {
    out.nx = -dx;
    out.ny = -dy;
    out.nz = -dz;
  } else {
    const x = world[axis * 4]!, y = world[axis * 4 + 1]!, z = world[axis * 4 + 2]!;
    const scale = side / Math.hypot(x, y, z);
    out.nx = x * scale;
    out.ny = y * scale;
    out.nz = z * scale;
  }
  return true;
}

/** Resolves which IR source owns a `surfaceId` (e.g. `"settings:panel-a"` -> `"settings"`). */
export function sourceIdForSurface(
  surfaceId: string,
  knownSources: ReadonlySet<string>,
): string {
  const colon = surfaceId.indexOf(":");
  if (colon > 0) {
    const prefix = surfaceId.slice(0, colon);
    if (knownSources.has(prefix)) return prefix;
  }
  return DEFAULT_OVERLAY_SOURCE_ID;
}

/** webxr hears of another actor's surface behind its own again after it moved this far, in metres. */
const OTHER_ACTOR_STEP = 0.01;

const HANDS: readonly ArbiterHand[] = ["left", "right"];

export class OverlayRayArbiter {
  private readonly states: Record<ArbiterHand, HandFocusState> = {
    left: {
      hand: "left",
      sourceId: null,
      surfaceId: null,
      distance: Infinity,
      cursorPlane: null,
      lockedSourceId: null,
      otherActorBehind: null,
    },
    right: {
      hand: "right",
      sourceId: null,
      surfaceId: null,
      distance: Infinity,
      cursorPlane: null,
      lockedSourceId: null,
      otherActorBehind: null,
    },
  };

  /** What the surface each hand points at is anchored to. */
  private readonly surfaceAnchors: Record<ArbiterHand, RenderAnchor | undefined> = {
    left: undefined,
    right: undefined,
  };

  /**
   * Locks a hand's focus to `sourceId` while a grab is active, or clears the lock with `null`.
   * A clear `from` a source leaves a lock another source holds.
   */
  setGrabLock(hand: ArbiterHand, sourceId: string | null, from?: string): void {
    const state = this.states[hand];
    if (sourceId == null && from != null && state.lockedSourceId !== from) return;
    state.lockedSourceId = sourceId;
  }

  /** Clears any focus or grab lock held by a removed source. */
  clearSource(sourceId: string): RayFocusChange[] {
    this.bounds.delete(sourceId);
    const changes: RayFocusChange[] = [];
    for (const hand of HANDS) {
      const s = this.states[hand];
      if (s.lockedSourceId === sourceId) s.lockedSourceId = null;
      if (s.sourceId === sourceId) {
        s.sourceId = null;
        s.surfaceId = null;
        s.distance = Infinity;
        s.cursorPlane = null;
        s.otherActorBehind = null;
        changes.push({
          hand,
          prevSourceId: sourceId,
          nextSourceId: null,
          surfaceId: null,
          distance: Infinity,
          cursorPlane: null,
          otherActorBehind: null,
        });
      }
    }
    return changes;
  }

  /**
   * Intersects both controller rays against all UI surfaces and ray volumes in `payload`,
   * updating per-hand focus and returning any `sourceId` transitions.
   */
  update(
    payload: WebXRRaythreeRenderPayload,
    anchors: RenderAnchors,
    knownSources: ReadonlySet<string>,
  ): RayFocusChange[] {
    const changes: RayFocusChange[] = [];
    const surfaces = payload.ui.surfaces;
    const instances = payload.leftEye.frame.instances;
    const geometries = payload.leftEye.assets.geometries;

    for (let h = 0; h < HANDS.length; h++) {
      const hand = HANDS[h]!;
      const state = this.states[hand];
      const ray = anchors[hand === "left" ? "left-ray" : "right-ray"];

      let bestSource: string | null = null;
      let bestSurface: string | null = null;
      let bestDist = Infinity;
      let bestPlane: CursorPlane | null = null;
      let bestAnchor: RenderAnchor | undefined;
      /** The nearest surface or volume of another actor than webxr, also when webxr's is nearer. */
      let otherDist = Infinity;

      if (ray && ray.length >= 16) {
        // 1. UI surfaces (unit square -0.5..0.5 in local space).
        // Both sides stop the ray, also of a `singleSided` one: that is a display's backplate, all
        // there is here of a display showing a picture, seen from the front.
        if (surfaces) {
          const ownHandSpace = `${hand}-hand`;
          const ownRaySpace = `${hand}-ray`;
          for (let i = 0; i < surfaces.length; i++) {
            const surf = surfaces[i]!;
            // A controller's own laser must not collide with a surface rigidly mounted on that
            // same hand (e.g. the wrist menu and its toast stack). Carried windows use `follow`
            // or `smoothing`, so only skip non-carried self-mounted surfaces.
            const anchorSpace = surf.renderAnchor?.space;
            if (
              (anchorSpace === ownHandSpace || anchorSpace === ownRaySpace) &&
              !surf.renderAnchor?.follow &&
              !surf.renderAnchor?.smoothing
            ) {
              continue;
            }
            const src = sourceIdForSurface(surf.surfaceId, knownSources);
            if (state.lockedSourceId && src !== state.lockedSourceId) continue;
            if (
              intersectRayWithQuad(
                ray,
                surf.worldMatrix,
                0.5,
                0.5,
                false,
                src === DEFAULT_OVERLAY_SOURCE_ID ? bestDist : otherDist,
                scratchHit,
              )
            ) {
              if (src !== DEFAULT_OVERLAY_SOURCE_ID) otherDist = scratchHit.distance;
              if (scratchHit.distance >= bestDist) continue;
              bestDist = scratchHit.distance;
              bestSource = src;
              bestSurface = surf.surfaceId;
              bestAnchor = surf.renderAnchor;
              bestPlane = [
                scratchHit.px,
                scratchHit.py,
                scratchHit.pz,
                scratchHit.nx,
                scratchHit.ny,
                scratchHit.nz,
              ];
            }
          }
        }

        // 2. Meshes that scene sources take rays with (`rayVolume`).
        for (let i = 0; i < instances.length; i++) {
          const inst = instances[i]!;
          const src = (inst.renderProps as { rayVolume?: string } | undefined)?.rayVolume;
          if (src === undefined || !knownSources.has(src)) continue;
          if (state.lockedSourceId && src !== state.lockedSourceId) continue;
          const bounds = this.volumeBounds(src, inst.geometryId, geometries);
          if (!bounds) continue;
          if (
            intersectRayWithBox(
              ray,
              inst.worldMatrix,
              bounds[0],
              bounds[1],
              src === DEFAULT_OVERLAY_SOURCE_ID ? bestDist : otherDist,
              scratchHit,
            )
          ) {
            if (src !== DEFAULT_OVERLAY_SOURCE_ID) otherDist = scratchHit.distance;
            if (scratchHit.distance >= bestDist) continue;
            bestDist = scratchHit.distance;
            bestSource = src;
            bestSurface = `${src}:volume`;
            bestAnchor = (inst as Anchored).renderAnchor;
            bestPlane = [
              scratchHit.px,
              scratchHit.py,
              scratchHit.pz,
              scratchHit.nx,
              scratchHit.ny,
              scratchHit.nz,
            ];
          }
        }
      }

      // If grab-locked, hold focus on the locked source even if the ray briefly misses its quad.
      const nextSource = state.lockedSourceId ?? bestSource;
      const prevSource = state.sourceId;
      const prevDist = state.distance;
      const prevPlane = state.cursorPlane;
      const prevBehind = state.otherActorBehind;
      const behind = nextSource === DEFAULT_OVERLAY_SOURCE_ID && otherDist < Infinity
        ? otherDist
        : null;
      const behindMoved = nextSource === DEFAULT_OVERLAY_SOURCE_ID && (
        behind === null || prevBehind === null
          ? behind !== prevBehind
          : Math.abs(behind - prevBehind) > OTHER_ACTOR_STEP
      );

      state.sourceId = nextSource;
      state.surfaceId = bestSurface;
      state.distance = bestDist;
      state.cursorPlane = bestPlane;
      this.surfaceAnchors[hand] = bestAnchor;
      // What webxr was last told, so that slow movement adds up to a new message.
      if (prevSource !== nextSource || behindMoved) state.otherActorBehind = behind;

      const secondaryMoved = nextSource !== null &&
        nextSource !== DEFAULT_OVERLAY_SOURCE_ID &&
        prevSource === nextSource &&
        (
          Math.abs(bestDist - prevDist) > 0.005 ||
          (bestPlane != null && prevPlane != null &&
            (Math.abs(bestPlane[0] - prevPlane[0]) > 0.005 ||
              Math.abs(bestPlane[1] - prevPlane[1]) > 0.005 ||
              Math.abs(bestPlane[2] - prevPlane[2]) > 0.005))
        );

      if (prevSource !== nextSource || secondaryMoved || behindMoved) {
        changes.push({
          hand,
          prevSourceId: prevSource === nextSource ? null : prevSource,
          nextSourceId: nextSource,
          surfaceId: bestSurface,
          distance: bestDist,
          cursorPlane: bestPlane,
          otherActorBehind: behind,
        });
      }
    }

    return changes;
  }

  /**
   * Puts the lasers and cursor dots that are on another actor's surface where {@link update} just
   * found it. The plane they came with went from here to webxr and back, so on a surface that
   * moves (the wrist menu) it is where the surface was several frames ago.
   */
  placeCursors(payload: WebXRRaythreeRenderPayload): void {
    const eyes = payload.rightEye === payload.leftEye
      ? [payload.leftEye]
      : [payload.leftEye, payload.rightEye];
    for (const eye of eyes) {
      for (const instance of eye.frame.instances) {
        const item = instance as Anchored & { renderProps?: PetplayRenderProps };
        const props = item.renderProps;
        if (props?.overlayRole !== "pointer" || props.cursorSource === undefined) continue;
        const space = item.renderAnchor?.space;
        const hand = space === "left-ray" ? "left" : space === "right-ray" ? "right" : null;
        if (!hand) continue;
        const { sourceId, cursorPlane } = this.states[hand];
        const hit = cursorPlane && sourceId === props.cursorSource;
        // Off the surface now, but not yet for webxr: the last plane holds until it hears.
        item.renderProps = hit
          ? { ...props, cursorPlane, cursorAnchor: this.surfaceAnchors[hand] }
          : { ...props, cursorAnchor: undefined };
      }
    }
  }

  /** Bounding boxes of `rayVolume` meshes by source and geometry. */
  private readonly bounds = new Map<
    string,
    Map<number, readonly [ArrayLike<number>, ArrayLike<number>]>
  >();

  /** A geometry comes once, when it is new or changed, so its box is kept for later frames. */
  private volumeBounds(
    sourceId: string,
    geometryId: number,
    geometries: WebXRRaythreeRenderPayload["leftEye"]["assets"]["geometries"],
  ): readonly [ArrayLike<number>, ArrayLike<number>] | undefined {
    let known = this.bounds.get(sourceId);
    if (!known) this.bounds.set(sourceId, known = new Map());
    const arrived = geometries.find((geometry) => geometry.id === geometryId)?.bounds;
    if (arrived?.min && arrived.max) known.set(geometryId, [arrived.min, arrived.max]);
    return known.get(geometryId);
  }

  getSnapshot(): { left: HandFocusState; right: HandFocusState } {
    return {
      left: { ...this.states.left },
      right: { ...this.states.right },
    };
  }
}

/** A `RAYFOCUS` message for one actor (`classes/uiActorHost.ts`'s `RayFocusMessage`). */
export type RayFocusPost = {
  target: string;
  payload: {
    hand: ArbiterHand;
    sourceId: string;
    focused: boolean;
    surfaceId: string | null;
    distance: number;
    cursorPlane: CursorPlane | null;
    otherActorBehind: number | null;
  };
};

/**
 * The `RAYFOCUS` messages for focus changes: the source that lost a hand and the one that gained
 * it are told, and `webxr` hears about every secondary source's change too (it forwards that hand's
 * input to the focused actor and stops acting on it itself). `targetFor` maps a source to its
 * actor (`webxr` for {@link DEFAULT_OVERLAY_SOURCE_ID}).
 */
export function rayFocusPosts(
  changes: readonly RayFocusChange[],
  targetFor: (sourceId: string) => string | null,
  webxrTarget: string | null,
): RayFocusPost[] {
  const posts: RayFocusPost[] = [];
  const post = (sourceId: string, payload: RayFocusPost["payload"]) => {
    const target = targetFor(sourceId) ??
      (sourceId === DEFAULT_OVERLAY_SOURCE_ID ? webxrTarget : null);
    if (target) posts.push({ target, payload });
    if (webxrTarget && target !== webxrTarget) posts.push({ target: webxrTarget, payload });
  };
  for (const ch of changes) {
    if (ch.prevSourceId) {
      post(ch.prevSourceId, {
        hand: ch.hand,
        sourceId: ch.prevSourceId,
        focused: false,
        surfaceId: null,
        distance: Infinity,
        cursorPlane: null,
        otherActorBehind: null,
      });
    }
    if (ch.nextSourceId) {
      post(ch.nextSourceId, {
        hand: ch.hand,
        sourceId: ch.nextSourceId,
        focused: true,
        surfaceId: ch.surfaceId,
        distance: ch.distance,
        cursorPlane: ch.cursorPlane,
        otherActorBehind: ch.otherActorBehind,
      });
    }
  }
  return posts;
}
