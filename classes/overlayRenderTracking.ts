import * as THREE from "three";
import { createDefaultLowerers, type RenderLowerer } from "../submodules/raythree/src/lib.ts";
import { resolvePetplayRenderProps } from "./renderProps.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";
import { type CarryPush, epochNowMs } from "./environment/carryPush.ts";

export type RenderAnchorSpace =
  | "head"
  | "left-hand"
  | "right-hand"
  | "left-ray"
  | "right-ray"
  | "world-origin";
export type RenderAnchor = {
  space: RenderAnchorSpace;
  localMatrix: Float64Array;
  /** Carried by a grab ({@link RenderTrackingFollow}) rather than parented to the space. */
  follow?: true;
  /** Carried by two hands: held in the {@link followFrame} spanning both grab points. */
  pair?: FollowPair;
  /** Grab smoothing (`grabSmoothing`, 0..1) the presenter applies to the carry's frame. */
  smoothing?: number;
  /** Attach smoothed carry relative to the controller (`device⁻¹ × smoothed`) for heavy-scene smoothness. */
  relativeCarry?: boolean;
  /** Anchor-local push/pull velocity (m/s) for 120 Hz extrapolation between scene packets. */
  pushVelocity?: readonly [number, number, number];
  /** The carry's push timeline sample `localMatrix` was captured at (see `carryPush.ts`). */
  push?: CarryPush;
};

/** The second hand of a two-hand grab, and each pointer's grab point in its own space. */
export type FollowPair = {
  space: RenderAnchorSpace;
  points: [ArrayLike<number>, ArrayLike<number>];
};
export type Anchored = { renderAnchor?: RenderAnchor };
export type RenderAnchors = Partial<Record<RenderAnchorSpace, ArrayLike<number>>>;
const spaces: readonly string[] = [
  "head",
  "left-hand",
  "right-hand",
  "left-ray",
  "right-ray",
  "world-origin",
];

/**
 * Set on a subtree root ({@link setRenderTrackingFollow}) while something tracked carries it but
 * it is not parented there: a window held by a controller. Its items are sent relative to `pose`,
 * the world pose of `space` that the worker placed the subtree from, so the renderer re-poses them
 * with its own fresh tracking like children of that space. `pose` must be the exact sample used
 * (a grab's pointer pose at apply time): any other sample of the same space differs by up to a
 * frame of hand motion, which shows as jitter. `active` lets a grab that ended without notice
 * lapse.
 */
export type RenderTrackingFollow = {
  space: RenderAnchorSpace;
  /** The {@link followFrame} the worker placed the subtree from. */
  pose: THREE.Matrix4;
  active: () => boolean;
  pair?: FollowPair;
  /** Grab smoothing the presenters apply to the carry's frame, once per displayed frame. */
  smoothing?: number;
  /** Attach smoothed carry relative to the controller (`device⁻¹ × smoothed`). */
  relativeCarry?: boolean;
  /** Anchor-local push/pull velocity (m/s) for 120 Hz extrapolation between scene packets. */
  pushVelocity?: readonly [number, number, number];
  /** The latest push/pull sample ({@link carryPushSample}). */
  push?: CarryPush;
};

/**
 * Carries by subtree root. Kept off `userData`: r3f replaces an object's whole `userData` whenever
 * its element re-renders with an inline `userData={{…}}` (the spatial nodes do), and grabbing or
 * letting go re-renders the node. A carry stored there was lost on the grab's second frame (a new
 * one re-measured the offset: a jump of up to 4 cm, 3°) and again on release (the landing found a
 * different carry and was skipped, leaving the window where the worker's smoothing had it: a snap).
 */
const renderTrackingFollows = new WeakMap<THREE.Object3D, RenderTrackingFollow>();

export function getRenderTrackingFollow<T extends RenderTrackingFollow = RenderTrackingFollow>(
  root: THREE.Object3D,
): T | undefined {
  return renderTrackingFollows.get(root) as T | undefined;
}

export function setRenderTrackingFollow(
  root: THREE.Object3D,
  follow: RenderTrackingFollow | undefined,
): void {
  if (follow == null) renderTrackingFollows.delete(root);
  else renderTrackingFollows.set(root, follow);
}

/** Key of a carry's frame: one pointer space, or both for two hands. */
export function followKey(space: RenderAnchorSpace, pair?: FollowPair): string {
  return pair == null ? space : `${space}+${pair.space}`;
}

/** Applies of one carry closer together than this are the same worker frame. */
const SAME_FRAME_MS = 3;
/** A move from rest is taken to have started at most this long before its first sample. */
const MOVE_START_MS = 15;
const pushSampleInverse = new THREE.Matrix4();
const pushSampleLocal = new THREE.Matrix4();
/** When each carry was last placed without moving: a move starting after it begins there. */
const pushHeldAt = new WeakMap<RenderTrackingFollow, number>();

/**
 * Stamps the carry's push timeline (`carryPush.ts`) where the worker places the carry, once per
 * apply, with where the root now sits in the pointer's frame (`pose⁻¹ × root`): exactly the local
 * offset its items are shipped with until the next apply. Pushing and pulling move the root in
 * the pointer's frame; moving the hand does not.
 */
export function stampCarryPush(follow: RenderTrackingFollow, root: THREE.Object3D): void {
  if (follow.pair) return;
  pushSampleInverse.copy(follow.pose).invert();
  if (!Number.isFinite(pushSampleInverse.elements[0])) return;
  root.updateWorldMatrix(true, false);
  const e = pushSampleLocal.copy(pushSampleInverse).multiply(root.matrixWorld).elements;
  const offset = [e[12], e[13], e[14]] as const;
  const last = follow.push;
  const at = epochNowMs();
  if (last && near(last.offset, offset)) {
    // Still: the same sample, unless it ends a move from an earlier frame (a stop sample).
    if (near(last.prevOffset, last.offset)) {
      pushHeldAt.set(follow, at);
      return;
    }
    if (at - last.at < SAME_FRAME_MS) return;
    follow.push = { at, offset: last.offset, prevAt: last.at, prevOffset: last.offset };
    pushHeldAt.set(follow, at);
    return;
  }
  if (last && at - last.at < SAME_FRAME_MS && !near(last.prevOffset, last.offset)) {
    // Moved again within the frame: the frame's sample is where it ends up.
    follow.push = { ...last, offset };
    return;
  }
  // A move from rest starts where the carry was last placed still, at most a frame back:
  // interpolating from an older sample would start the push early.
  const moving = last != null && !near(last.prevOffset, last.offset);
  const prevAt = last == null
    ? at
    : moving
    ? last.at
    : Math.max(last.at, pushHeldAt.get(follow) ?? 0, at - MOVE_START_MS);
  follow.push = { at, offset, prevAt, prevOffset: last?.offset ?? offset };
}

/** The carry's latest push sample ({@link stampCarryPush}), for its presenter messages. */
export function carryPushSample(follow: RenderTrackingFollow): CarryPush | undefined {
  return follow.pair ? undefined : follow.push;
}

function near(a: readonly number[], b: readonly number[]): boolean {
  return Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6 &&
    Math.abs(a[2] - b[2]) < 1e-6;
}

const frameA = new THREE.Matrix4();
const frameB = new THREE.Matrix4();
const pointA = new THREE.Vector3();
const pointB = new THREE.Vector3();
const frameX = new THREE.Vector3();
const frameY = new THREE.Vector3();
const frameZ = new THREE.Vector3();
const upB = new THREE.Vector3();

/**
 * The frame a carried subtree is held in. One hand: the pointer pose. Two hands: origin at the
 * midpoint of the grab points, x from the first to the second, up from both hands' up directions,
 * uniformly scaled by their distance. A two-pointer grab moves, turns, twists and scales the
 * window with exactly these quantities, so between worker frames the window stays put in this
 * frame and the renderer can carry it with fresh poses of both controllers.
 */
export function followFrame(
  anchors: Partial<Record<string, ArrayLike<number>>>,
  space: RenderAnchorSpace,
  pair: FollowPair | undefined,
  target = new THREE.Matrix4(),
): THREE.Matrix4 | null {
  const a = anchors[space];
  if (!a) return null;
  if (pair == null) return target.fromArray(a as number[]);
  const b = anchors[pair.space];
  if (!b) return null;
  frameA.fromArray(a as number[]);
  frameB.fromArray(b as number[]);
  pointA.fromArray(pair.points[0] as number[]).applyMatrix4(frameA);
  pointB.fromArray(pair.points[1] as number[]).applyMatrix4(frameB);
  frameX.subVectors(pointB, pointA);
  const distance = frameX.length();
  if (distance < 1e-6) return null;
  frameX.divideScalar(distance);
  frameY.set(0, 1, 0).transformDirection(frameA).add(upB.set(0, 1, 0).transformDirection(frameB));
  frameY.addScaledVector(frameX, -frameY.dot(frameX));
  if (frameY.lengthSq() < 1e-8) {
    // Both hands' up directions lie along the axis: any perpendicular is as good.
    frameY.set(0, 0, 1).addScaledVector(frameX, -frameX.z);
    if (frameY.lengthSq() < 1e-8) frameY.set(0, 1, 0).addScaledVector(frameX, -frameX.y);
  }
  frameY.normalize();
  frameZ.crossVectors(frameX, frameY);
  target.makeBasis(frameX, frameY, frameZ);
  target.scale(upB.setScalar(distance));
  return target.setPosition(pointA.add(pointB).multiplyScalar(0.5));
}

/** IWER defines grip space relative to its target-ray space, rather than the tracked device. */
export function setRenderHandAnchors(
  anchors: RenderAnchors,
  hand: "left" | "right",
  targetRay: ArrayLike<number>,
  gripOffset?: ArrayLike<number>,
): void {
  anchors[`${hand}-ray`] = targetRay;
  anchors[`${hand}-hand`] = gripOffset
    ? new THREE.Matrix4().fromArray(targetRay).multiply(new THREE.Matrix4().fromArray(gripOffset))
      .elements
    : targetRay;
}

/**
 * The nearest tracked root defines a local transform, without baking its old tracking pose.
 *
 * Returns `previous` itself when the anchor is unchanged: UI snapshots are rebuilt every frame,
 * and a fresh anchor per item per frame was a large share of the scene worker's promoted garbage.
 */
export function captureRenderAnchor(
  object: THREE.Object3D,
  worldMatrix: ArrayLike<number>,
  /** Transform of `worldMatrix` relative to `object` (an instance matrix), if any. */
  objectLocal?: ArrayLike<number>,
  previous?: RenderAnchor,
  /** Where `objectLocal`'s 16 elements start. */
  objectLocalOffset = 0,
): RenderAnchor | undefined {
  const found = anchorRootOf(object);
  const root = found.root;
  if (root == null) return undefined;
  if (found.follow) {
    const follow = renderTrackingFollows.get(root)!;
    const inv = getFollowPoseInverse(follow.pose);
    if (inv === null) return undefined;
    localMatrixUnder(root, object, worldMatrix, objectLocal, objectLocalOffset);
    followHelper.copy(inv).multiply(root.matrixWorld).multiply(
      chainHelper.fromArray(localScratch as unknown as number[]),
    );
    localScratch.set(followHelper.elements);
    const push = carryPushSample(follow);
    const pv = follow.pushVelocity;
    const prevPv = previous?.pushVelocity;
    const samePv = pv === prevPv || (pv != null && prevPv != null &&
      Math.abs(pv[0] - prevPv[0]) < 1e-4 &&
      Math.abs(pv[1] - prevPv[1]) < 1e-4 &&
      Math.abs(pv[2] - prevPv[2]) < 1e-4);
    if (
      previous?.follow && previous.space === follow.space && previous.pair === follow.pair &&
      previous.smoothing === (follow.smoothing || undefined) &&
      previous.relativeCarry === (follow.relativeCarry || undefined) &&
      samePv &&
      previous.push === push &&
      sameElementsApprox(previous.localMatrix, localScratch, 1e-5)
    ) {
      return previous;
    }
    return {
      space: follow.space,
      follow: true,
      ...(follow.pair ? { pair: follow.pair } : {}),
      ...(follow.smoothing ? { smoothing: follow.smoothing } : {}),
      ...(follow.relativeCarry ? { relativeCarry: true } : {}),
      ...(pv ? { pushVelocity: [pv[0], pv[1], pv[2]] as const } : {}),
      ...(push ? { push } : {}),
      localMatrix: localScratch.slice(),
    };
  }
  const space = root.userData.renderTrackingAnchor as RenderAnchorSpace;
  if (Math.abs(root.matrixWorld.determinant()) < 1e-12) return undefined;
  localMatrixUnder(root, object, worldMatrix, objectLocal, objectLocalOffset);
  if (
    previous != null && !previous.follow && previous.space === space &&
    sameElements(previous.localMatrix, localScratch)
  ) {
    return previous;
  }
  return { space, localMatrix: localScratch.slice() };
}

const followHelper = new THREE.Matrix4();
const followPoseCacheSrc = new Float64Array(16);
const followPoseCacheInv = new THREE.Matrix4();
let followPoseCacheValid = false;
let followPoseCacheDetOk = false;

function getFollowPoseInverse(pose: THREE.Matrix4): THREE.Matrix4 | null {
  const el = pose.elements;
  if (followPoseCacheValid && sameElements(followPoseCacheSrc, el)) {
    return followPoseCacheDetOk ? followPoseCacheInv : null;
  }
  followPoseCacheSrc.set(el);
  followPoseCacheValid = true;
  if (Math.abs(pose.determinant()) < 1e-12) {
    followPoseCacheDetOk = false;
    return null;
  }
  followPoseCacheInv.copy(pose).invert();
  followPoseCacheDetOk = true;
  return followPoseCacheInv;
}

const localHelper = new THREE.Matrix4();
/** {@link localMatrixUnder}'s result; copied out only when an anchor changes. */
const localScratch = new Float64Array(16);

function sameElements(left: ArrayLike<number>, right: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i++) if (left[i] !== right[i]) return false;
  return true;
}

function sameElementsApprox(left: ArrayLike<number>, right: ArrayLike<number>, eps: number): boolean {
  for (let i = 0; i < 16; i++) {
    if (Math.abs(left[i]! - right[i]!) > eps) return false;
  }
  return true;
}

const chainHelper = new THREE.Matrix4();
const checkHelper = new THREE.Matrix4();
const objectLocalHelper = new THREE.Matrix4();
const IDENTITY = new THREE.Matrix4();

/**
 * One extraction pass ({@link beginRenderAnchorFrame} … {@link endRenderAnchorFrame}): within it
 * the scene does not change, so each object's anchor, its chain of local matrices below that
 * anchor and each anchor's inverse world matrix are worked out once and shared by everything
 * below, instead of walking up and multiplying per element. 0: no pass, nothing is reused.
 */
let anchorPass = 0;
let anchorPassCount = 0;

/** Starts an extraction pass; the scene's matrices must be up to date and stay put until its end. */
export function beginRenderAnchorFrame(): void {
  anchorPass = ++anchorPassCount;
}

export function endRenderAnchorFrame(): void {
  anchorPass = 0;
}

type AnchorRootMemo = { pass: number; root: THREE.Object3D | null; follow: boolean };
const anchorRootMemos = new WeakMap<THREE.Object3D, AnchorRootMemo>();
const NO_ANCHOR: AnchorRootMemo = { pass: 0, root: null, follow: false };

/**
 * The nearest object at or above `object` that decides its anchor: an active grab carry, a
 * tracked `renderTrackingAnchor`, or `"world"` (none). Untracked spaces are passed through.
 */
function anchorRootOf(object: THREE.Object3D): AnchorRootMemo {
  let memo = anchorRootMemos.get(object);
  if (memo !== undefined && anchorPass !== 0 && memo.pass === anchorPass) return memo;
  // Nearly every object has neither: this runs for each one of the scene, every frame.
  const anchor = object.userData?.renderTrackingAnchor;
  const follow = renderTrackingFollows.get(object);
  let root: THREE.Object3D | null;
  let isFollow = false;
  if (follow?.active() && spaces.includes(follow.space)) {
    root = object;
    isFollow = true;
  } else if (anchor === "world") {
    root = null;
  } else if (anchor !== undefined && spaces.includes(anchor)) {
    root = object;
  } else {
    const above = object.parent ? anchorRootOf(object.parent) : NO_ANCHOR;
    root = above.root;
    isFollow = above.follow;
  }
  if (memo === undefined) {
    memo = { pass: 0, root, follow: isFollow };
    anchorRootMemos.set(object, memo);
  }
  memo.pass = anchorPass;
  memo.root = root;
  memo.follow = isFollow;
  return memo;
}

type ChainMemo = { pass: number; root: THREE.Object3D; matrix: THREE.Matrix4 };
const chainMemos = new WeakMap<THREE.Object3D, ChainMemo>();

/** The product of local matrices from just below `root` down to `object` (identity at `root`). */
function chainUnder(root: THREE.Object3D, object: THREE.Object3D): THREE.Matrix4 {
  if (object === root) return IDENTITY;
  let memo = chainMemos.get(object);
  if (memo !== undefined && anchorPass !== 0 && memo.pass === anchorPass && memo.root === root) {
    return memo.matrix;
  }
  const parent = object.parent;
  const above = parent == null || parent === root ? IDENTITY : chainUnder(root, parent);
  if (memo === undefined) {
    memo = { pass: 0, root, matrix: new THREE.Matrix4() };
    chainMemos.set(object, memo);
  }
  memo.matrix.multiplyMatrices(above, object.matrix);
  memo.pass = anchorPass;
  memo.root = root;
  return memo.matrix;
}

type InverseMemo = { pass: number; matrix: THREE.Matrix4 };
const inverseMemos = new WeakMap<THREE.Object3D, InverseMemo>();

function worldInverseOf(root: THREE.Object3D): THREE.Matrix4 {
  let memo = inverseMemos.get(root);
  if (memo !== undefined && anchorPass !== 0 && memo.pass === anchorPass) return memo.matrix;
  if (memo === undefined) {
    memo = { pass: 0, matrix: new THREE.Matrix4() };
    inverseMemos.set(root, memo);
  }
  memo.matrix.copy(root.matrixWorld).invert();
  memo.pass = anchorPass;
  return memo.matrix;
}

/**
 * Prefer the product of local matrices below the anchor: it does not change while the anchor
 * moves, so an unchanged scene keeps bit-identical anchor matrices (see fingerprintScene).
 * Inverting the moving world matrix instead adds float noise every frame. Fall back to that
 * when the chain does not reproduce `worldMatrix` (stale or externally set matrices).
 */
function localMatrixUnder(
  root: THREE.Object3D,
  object: THREE.Object3D,
  worldMatrix: ArrayLike<number>,
  objectLocal: ArrayLike<number> | undefined,
  objectLocalOffset: number,
): void {
  const local = localHelper.copy(chainUnder(root, object));
  if (objectLocal) local.multiply(objectLocalHelper.fromArray(objectLocal as number[], objectLocalOffset));
  checkHelper.multiplyMatrices(root.matrixWorld, local);
  let error = 0, scale = 0;
  for (let i = 0; i < 16; i++) {
    error = Math.max(error, Math.abs(checkHelper.elements[i]! - Number(worldMatrix[i])));
    scale = Math.max(scale, Math.abs(Number(worldMatrix[i])));
  }
  if (error <= 1e-4 * Math.max(1, scale)) {
    localScratch.set(local.elements);
    return;
  }
  const inverted = chainHelper.multiplyMatrices(
    worldInverseOf(root),
    local.fromArray(worldMatrix as number[]),
  ).elements;
  // uikit derives matrixWorld from layout, so its nodes take this path. Holding the previous
  // result through rounding noise keeps them bit-identical while nothing moves.
  const previous = objectLocal ? undefined : invertedLocals.get(object);
  if (previous) {
    let drift = 0, size = 1;
    for (let i = 0; i < 16; i++) {
      drift = Math.max(drift, Math.abs(previous[i]! - inverted[i]!));
      size = Math.max(size, Math.abs(inverted[i]!));
    }
    if (drift <= 1e-9 * size) {
      localScratch.set(previous);
      return;
    }
  }
  localScratch.set(inverted);
  if (!objectLocal) invertedLocals.set(object, localScratch.slice());
}

const invertedLocals = new WeakMap<THREE.Object3D, Float64Array>();

export function anchoredLowerers(): RenderLowerer[] {
  return createDefaultLowerers().map((lowerer) => ({
    canLower: (object) => lowerer.canLower(object),
    lower: (object, context) =>
      lowerer.lower(object, context).map((instance) => {
        (instance as typeof instance & Anchored).renderAnchor = captureRenderAnchor(
          object,
          instance.worldMatrix,
        );
        (instance as typeof instance & { vrcCameraHidden?: boolean }).vrcCameraHidden =
          object.userData.vrcCameraHidden === true;
        const renderProps = resolvePetplayRenderProps(object);
        Object.assign(instance, {
          passthroughKey: object.userData.passthroughKey === true,
          passthroughCutout: object.userData.passthroughCutout === true,
          ...(object.userData.desktopSurface
            ? { desktopSurface: object.userData.desktopSurface }
            : {}),
          ...(renderProps ? { renderProps } : {}),
          ...(renderProps?.hudOverUi ? { hudOverUi: true } : {}),
        });
        return instance;
      }),
  }));
}

const resolveOldMatrix = new THREE.Matrix4();
const resolveNextMatrix = new THREE.Matrix4();
const resolveLocalMatrix = new THREE.Matrix4();
const resolveDeltaMatrix = new THREE.Matrix4();
const resolvePlaneVector = new THREE.Vector4();
const resolveNormalMatrix = new THREE.Matrix3();

/** Mutates only the child-owned working copy. The saved local matrices never change. */
export function resolveRenderAnchors(
  payload: WebXRRaythreeRenderPayload,
  anchors: RenderAnchors,
  /** Optional per-space tally of anchored items, resolved or not (tracking lost). */
  spaceCounts?: Partial<Record<RenderAnchorSpace, number>>,
  /**
   * Poses for grab-carried items only (`follow`), overriding `anchors`: a released grab holds
   * its window at the last shown pose until the worker's landed scene arrives.
   */
  followAnchors?: Partial<Record<string, ArrayLike<number>>>,
  /** Optional tally of grab-carried items per {@link followKey}. */
  followCounts?: Partial<Record<string, number>>,
  /** The presenter's smoothed frame for a smoothed carry, from its fresh unsmoothed one. */
  smoothFollow?: (
    key: string,
    frame: ArrayLike<number>,
    amount: number,
    anchor: RenderAnchor,
    itemWorldMatrix: ArrayLike<number>,
  ) => ArrayLike<number>,
  /** Seconds elapsed since the scene packet was received, for 120 Hz push/pull extrapolation. */
  sceneAgeSeconds = 0,
  /**
   * A pushed carry's local matrix at the presented moment of its push timeline (`carryPush.ts`);
   * `frozen` while a release holds the carry.
   */
  pushLocal?: (
    localMatrix: ArrayLike<number>,
    anchor: RenderAnchor & { push: NonNullable<RenderAnchor["push"]> },
    key: string,
    frozen: boolean,
  ) => ArrayLike<number>,
): number {
  const clampedAge = Number.isFinite(sceneAgeSeconds)
    ? Math.max(0, Math.min(0.08, sceneAgeSeconds))
    : 0;
  let count = 0;
  const resolve = (
    item: Anchored & {
      worldMatrix: Float32Array | Float64Array;
      normalMatrix?: Float64Array;
      clipping?: Float32Array;
    },
  ) => {
    const anchor = item.renderAnchor;
    if (!anchor) return;
    if (spaceCounts) spaceCounts[anchor.space] = (spaceCounts[anchor.space] ?? 0) + 1;
    let tracked: ArrayLike<number> | undefined | null = anchors[anchor.space];
    let isFrozen = false;
    let key = "";
    if (anchor.follow) {
      key = followKey(anchor.space, anchor.pair);
      if (followCounts) followCounts[key] = (followCounts[key] ?? 0) + 1;
      const frozen = followAnchors?.[key];
      isFrozen = frozen != null;
      tracked = frozen ??
        (anchor.pair ? followFrame(anchors, anchor.space, anchor.pair)?.elements : tracked);
      if (!frozen && tracked && anchor.smoothing && smoothFollow) {
        tracked = smoothFollow(key, tracked, anchor.smoothing, anchor, item.worldMatrix);
      }
    }
    // Hold last visual placement on tracking loss, matching the existing scene policy.
    if (!tracked) return;
    const localMat = anchor.follow && anchor.push && pushLocal
      ? pushLocal(
        anchor.localMatrix,
        anchor as RenderAnchor & { push: CarryPush },
        key,
        isFrozen,
      )
      : anchor.localMatrix;
    const old = resolveOldMatrix.fromArray(item.worldMatrix);
    const next = resolveNextMatrix.fromArray(tracked).multiply(
      resolveLocalMatrix.fromArray(localMat),
    );
    if (item.clipping && Math.abs(old.determinant()) > 1e-12) {
      const delta = resolveDeltaMatrix.copy(next).multiply(old.invert());
      const planeTransform = delta.invert().transpose();
      for (let i = 0; i < 16; i += 4) {
        resolvePlaneVector.fromArray(item.clipping, i).applyMatrix4(planeTransform);
        resolvePlaneVector.toArray(item.clipping, i);
      }
    }
    // The process transport JSON-encodes typed arrays as numeric-keyed objects.
    // Indexed writes work for that wire representation as well as typed arrays.
    for (let i = 0; i < 16; i++) item.worldMatrix[i] = next.elements[i];
    if (item.normalMatrix) resolveNormalMatrix.getNormalMatrix(next).toArray(item.normalMatrix);
    count++;
  };
  // Extracted scene data is eye invariant; do not resolve an aliased eye twice.
  for (const item of payload.leftEye.frame.instances) resolve(item);
  if (payload.rightEye !== payload.leftEye) {
    for (const item of payload.rightEye.frame.instances) resolve(item);
  }
  for (const item of payload.ui.panels) resolve(item);
  for (const item of payload.ui.texts) resolve(item);
  for (const item of payload.ui.images) resolve(item);
  if (payload.ui.surfaces) for (const item of payload.ui.surfaces) resolve(item);
  return count;
}
