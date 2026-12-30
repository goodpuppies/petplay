/**
 * What a laser acts on when several things are in its way.
 *
 * The nearest surface wins. A surface is a window, display, keyboard, toolbar or other card: the
 * nearest ancestor with `userData.pointerSurface`, which every `GrabBox` has. Something without one
 * is a surface of its own. Where a surface is follows from the part of it that takes the ray, not
 * from an invisible grab hull in front of that part.
 *
 * `pointerEventsOrder` only picks between the parts of one surface (a display's screen before its
 * grab hull). It never puts one surface before another: exceptions to "the nearest wins" are
 * {@link POINTER_SURFACE_RULES}.
 *
 * Between UI of different actors `OverlayRayArbiter` picks, also the nearest. It tells webxr where
 * the next surface of another actor is ({@link getOtherActorBehind}), so that a rule never reaches
 * through one.
 */
import {
  type IntersectionOptions,
  type IntersectionSelector,
  type Pointer,
  setIntersectionSelector,
} from "@pmndrs/pointer-events";
import type { ArbiterHand } from "../overlayRayArbiter.ts";
import { getOtherActorBehind } from "./externalRayFocus.ts";

export const POINTER_SURFACE_KINDS = ["window", "display", "keyboard"] as const;
/** `window` is everything no rule is about, toolbars and small cards too. */
export type PointerSurfaceKind = typeof POINTER_SURFACE_KINDS[number];

export type PointerSurfaceRule = {
  name: string;
  /** With surfaces of this kind in front... */
  front: PointerSurfaceKind;
  /** ...the first surface behind them takes the ray, if it is of this kind. */
  takes: PointerSurfaceKind;
};

export const POINTER_SURFACE_RULES: readonly PointerSurfaceRule[] = [
  {
    name: "a keyboard behind displays takes the input, if nothing else is between them",
    front: "display",
    takes: "keyboard",
  },
];

type SceneObject = Parameters<IntersectionSelector>[0][number]["object"];

function surfaceOf(object: SceneObject): SceneObject {
  for (let node: SceneObject | null = object; node; node = node.parent) {
    if (node.userData.pointerSurface !== undefined) return node;
  }
  return object;
}

function kindOf(surface: SceneObject): PointerSurfaceKind {
  return surface.userData.pointerSurface ?? "window";
}

/** Which hand a ray pointer belongs to, by its options: all that a selector knows of the pointer. */
const hands = new WeakMap<IntersectionOptions, ArbiterHand>();

export function registerSurfacePointer(pointer: Pointer, hand: ArbiterHand): void {
  hands.set(pointer.options as IntersectionOptions, hand);
}

// Reused: this runs for every ray, every frame.
const surfaces: SceneObject[] = [];
/** For each of `surfaces`, the index of the hit that stands for it. */
const best: number[] = [];

/** Picks among everything a ray hits, see the top of this file. */
export const selectSurfaceHit: IntersectionSelector = (hits, orders, filter, options) => {
  surfaces.length = best.length = 0;
  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i]!;
    if (filter?.(hit) === false) continue;
    const surface = surfaceOf(hit.object);
    const known = surfaces.indexOf(surface);
    if (known < 0) {
      surfaces.push(surface);
      best.push(i);
      continue;
    }
    const other = best[known]!;
    const order = (orders[i] ?? 0) - (orders[other] ?? 0);
    if (order > 0 || (order === 0 && hit.distance < hits[other]!.distance)) best[known] = i;
  }

  const nearest = (except?: PointerSurfaceKind): number => {
    let found = -1;
    for (let s = 0; s < surfaces.length; s++) {
      if (except !== undefined && kindOf(surfaces[s]!) === except) continue;
      if (found < 0 || hits[best[s]!]!.distance < hits[best[found]!]!.distance) found = s;
    }
    return found;
  };
  let winner = nearest();
  if (winner >= 0) {
    const front = kindOf(surfaces[winner]!);
    for (const rule of POINTER_SURFACE_RULES) {
      if (rule.front !== front) continue;
      const behind = nearest(front);
      if (behind < 0 || kindOf(surfaces[behind]!) !== rule.takes) continue;
      const hand = options && hands.get(options);
      const otherActor = hand ? getOtherActorBehind(hand) : null;
      if (otherActor !== null && otherActor < hits[best[behind]!]!.distance) continue;
      winner = behind;
      break;
    }
  }
  const index = winner < 0 ? undefined : best[winner];
  surfaces.length = best.length = 0;
  return index;
};

setIntersectionSelector(selectSurfaceHit);
