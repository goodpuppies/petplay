/**
 * One-hand resize: while one hand grabs a window, holding that hand's trigger resizes it. Pulling
 * the hand away from the window shrinks it; bringing it closer grows it. Only the distance from
 * the hand to the window's centre counts, so it does not matter how the hand is turned or which
 * way it moves. The window holds still while the trigger is down. The thumbstick resizes it too
 * meanwhile: up grows it, down shrinks it ({@link advanceStickScale}).
 *
 * The size follows that distance exponentially ({@link oneHandScaledWidth}), so the same pull
 * feels the same on a small wrist menu and on a large display, and never inverts the window.
 * (This replaced the older gesture of hand travel along its tilted backward axis, which depended
 * on the wrist's angle and felt random.)
 *
 * Handle callbacks only know their `HandleState`, so the grab pointers register which hand and
 * input source they belong to ({@link registerGrabPointerHand}), and the wrapped `apply` finds its
 * store, and from it the grabbing pointer, among the scene's handle stores.
 */
import * as THREE from "three/webgpu";
import type { HandleState, HandleStore } from "@pmndrs/handle";
import type { Pointer } from "@pmndrs/pointer-events";
import { type Spring, spring } from "math/time";
import { getHandOriginWorldMatrix } from "./trackedOrigins.ts";
import { areHandsBusy } from "./handButtons.ts";
import { pulseHand } from "./haptics.ts";
import { getSetting } from "../settings.ts";
import { applyLaserGrabSmoothing } from "./grabSmoothing.ts";
import {
  followFrame,
  type FollowPair,
  getRenderTrackingFollow,
  type RenderTrackingFollow,
  setRenderTrackingFollow,
  stampCarryPush,
} from "../overlayRenderTracking.ts";
import {
  notifyFollowStart,
  requestFollowRelease,
  syncDisplaysNow,
} from "./controllerDeviceFrames.ts";
import { laserOffsetMatrix } from "./laserOffset.ts";

export type GrabHand = "left" | "right";

/** Natural-log size change per metre of distance: about 23 cm halves or doubles the window. */
export const ONE_HAND_SCALE_RATE = 3;
export const ONE_HAND_SCALE_MIN_WIDTH = 0.05;
export const ONE_HAND_SCALE_MAX_WIDTH = 8;
const TRIGGER_DOWN = 0.2;
/** Natural-log size change per second at full stick: about 0.6 s doubles or halves the window. */
export const ONE_HAND_STICK_SCALE_RATE = 1.2;

type GrabPointer = {
  hand: GrabHand;
  inputSource: XRInputSource;
  pointer: Pointer;
  /** The pointer's pose space: grip for the sphere, target ray for the ray. */
  space?: "hand" | "ray";
  /**
   * World pose of the render anchor `${hand}-${space}`, when the pointer's own pose is not that
   * frame (a tracked hand's grab pointers sit on optical joints, its anchors on the raw device).
   * False when unavailable; the pointer pose is used then.
   */
  anchorPose?: (target: THREE.Matrix4) => boolean;
};

const grabPointers = new Map<number, GrabPointer>();

const JOYSTICK_DEADZONE = 0.2;
let joystickYReader: ((hand: GrabHand) => number) | null = null;

/** Registers a live controller thumbstick Y reader (positive = push away, negative = pull closer). */
export function setJoystickYReader(reader: ((hand: GrabHand) => number) | null): void {
  joystickYReader = reader;
}

/** The thumbstick Y of a hand that holds nothing (what it holds uses the stick itself), else 0. */
export function readFreeHandStickY(hand: GrabHand): number {
  for (const entry of grabPointers.values()) {
    if (entry.hand === hand && entry.pointer.getPointerCapture() != null) return 0;
  }
  const raw = joystickYReader?.(hand) ?? 0;
  return Number.isFinite(raw) && Math.abs(raw) > JOYSTICK_DEADZONE ? raw : 0;
}

/** Reads the thumbstick Y axis for a grabbing pointer, with deadzone applied (0 when idle). */
export function readGrabPointerStickY(pointerId: number): number {
  const entry = grabPointers.get(pointerId);
  if (!entry) return 0;
  const raw = joystickYReader
    ? joystickYReader(entry.hand)
    : -(entry.inputSource.gamepad?.axes?.[3] ?? 0);
  if (!Number.isFinite(raw) || Math.abs(raw) <= JOYSTICK_DEADZONE) return 0;
  return raw;
}

/** Pointers resizing right now; their stick resizes instead of pushing, pulling or turning. */
const scalingPointers = new Set<number>();

/** Whether `pointerId` is trigger-resizing what it holds, so its stick belongs to the resize. */
export function isPointerOneHandScaling(pointerId: number): boolean {
  if (!scalingPointers.has(pointerId)) return false;
  const entry = grabPointers.get(pointerId);
  return entry != null && entry.pointer.getPointerCapture() != null &&
    triggerValue(entry.inputSource) >= TRIGGER_DOWN;
}

/** Returns the unregister function; a stale unregister leaves a newer registration alone. */
export function registerGrabPointerHand(
  pointer: Pointer,
  hand: GrabHand,
  inputSource: XRInputSource,
  space?: GrabPointer["space"],
  anchorPose?: GrabPointer["anchorPose"],
): () => void {
  const entry = { hand, inputSource, pointer, space, anchorPose };
  grabPointers.set(pointer.id, entry);
  return () => {
    if (grabPointers.get(pointer.id) === entry) grabPointers.delete(pointer.id);
  };
}

/** Which hand a registered grab pointer belongs to. */
export function grabPointerHand(pointerId: number): GrabHand | undefined {
  return grabPointers.get(pointerId)?.hand;
}

/**
 * Whether one of `hand`'s grab pointers is holding something. Its select ray goes quiet meanwhile,
 * or the trigger that resizes would also click whatever the ray points at.
 */
export function isHandGrabbing(hand: GrabHand): boolean {
  if (areHandsBusy()) return true;
  for (const entry of grabPointers.values()) {
    if (entry.hand === hand && entry.pointer.getPointerCapture() != null) return true;
  }
  return false;
}

/**
 * The window width once the hand is `distance` from the window's centre, having been
 * `startDistance` away when the trigger went down: further away is smaller, closer is larger.
 */
export function oneHandScaledWidth(
  startWidth: number,
  startDistance: number,
  distance: number,
): number {
  const width = startWidth * Math.exp((startDistance - distance) * ONE_HAND_SCALE_RATE);
  return Math.min(ONE_HAND_SCALE_MAX_WIDTH, Math.max(ONE_HAND_SCALE_MIN_WIDTH, width));
}

/**
 * Advances the stick's share of a resize, a natural-log size factor, by `stickY` (up positive) for
 * `dt` seconds. `baseWidth` is the width before the stick's factor; the result keeps the width
 * within its limits, so holding the stick against a limit does not wind up a dead zone.
 */
export function advanceStickScale(
  stickLog: number,
  stickY: number,
  dt: number,
  baseWidth: number,
): number {
  const next = stickLog + stickY * ONE_HAND_STICK_SCALE_RATE * dt;
  const lo = Math.log(ONE_HAND_SCALE_MIN_WIDTH / baseWidth);
  const hi = Math.log(ONE_HAND_SCALE_MAX_WIDTH / baseWidth);
  // Only the stick's own motion is clamped: a hand already past a limit leaves the log alone.
  if (stickY > 0 && next > hi) return Math.max(stickLog, hi);
  if (stickY < 0 && next < lo) return Math.min(stickLog, lo);
  return next;
}

/** How {@link withOneHandScale} measures the grabbed box, in world space. */
export type OneHandScaleMeasure = {
  width: () => number;
  center: (out: THREE.Vector3) => THREE.Vector3;
};

type Session = {
  pointerId: number;
  /** Set once the trigger has been up during this grab, so a trigger held into a grab is ignored. */
  armed: boolean;
  active?: {
    /** Hand-to-centre distance when the trigger went down. */
    distance: number;
    /** The centre then; the window holds still while resizing. */
    center: THREE.Vector3;
    scale: THREE.Vector3;
    width: number;
    /** The stick's accumulated natural-log size factor. */
    stickLog: number;
    /** Critically-damped width spring so hand-distance tremor and stick steps glide smoothly. */
    widthSpring: Spring<number>;
    lastMs: number;
  };
};

const sessions = new WeakMap<object, Session>();

function dropSession(target: object): void {
  const session = sessions.get(target);
  if (session != null) scalingPointers.delete(session.pointerId);
  sessions.delete(target);
}
const handMatrix = new THREE.Matrix4();
const handPosition = new THREE.Vector3();
const handQuaternion = new THREE.Quaternion();
const handScale = new THREE.Vector3();
const boxCenter = new THREE.Vector3();

/**
 * Reads the grabbing hand's position into `handPosition`. The UI actors (`settingsUi`, `chromeUi`)
 * have no XR controllers registered as hand origins; their grab pointer rides the controller
 * pose webxr forwards, so its origin stands in for the hand. Only the change in distance counts.
 */
function readHand(hand: GrabHand, input: GrabInput | undefined): boolean {
  if (getHandOriginWorldMatrix(`${hand}-hand`, handMatrix)) {
    handMatrix.decompose(handPosition, handQuaternion, handScale);
    return true;
  }
  if (input == null) return false;
  handPosition.copy(input.pointerWorldOrigin);
  return true;
}

function triggerValue(inputSource: XRInputSource): number {
  return inputSource.gamepad?.buttons[0]?.value ?? 0;
}

function storeFor(
  stores: Iterable<HandleStore<unknown>>,
  state: HandleState<unknown>,
): HandleStore<unknown> | undefined {
  for (const store of stores) {
    if (store.getState() === state) return store;
  }
  return undefined;
}

const resizedTargets = new WeakSet<object>();

/**
 * Whether a resize of `target` has ended since the last call. The hand has moved during the
 * resize, so anything measured against where the grab started (a hinge's pull-to-detach distance)
 * has to start over.
 */
export function consumeOneHandScaleEnd(target: object): boolean {
  return resizedTargets.delete(target);
}

/**
 * Adds the one-hand resize to a grab's `apply`. `measure` reads the grabbed box's width and centre
 * in world space. {@link GrabBox} applies this when its options carry `triggerResize`.
 *
 * While resizing, the store is rebased (`save`) every frame, so the hand's travel moves nothing,
 * and when the trigger comes up the grab carries on from where the window is.
 */
const smoothPrevPos = new THREE.Vector3();
const smoothPrevQuat = new THREE.Quaternion();
const smoothPrevScale = new THREE.Vector3();
const smoothLastMs = new WeakMap<THREE.Object3D, number>();

function applyWithOptionalLaserSmoothing<T>(
  state: HandleState<unknown>,
  target: THREE.Object3D,
  apply: (state: HandleState<unknown>, target: THREE.Object3D) => T,
  smoothingAmount: number,
): T {
  const active = smoothingAmount > 0;
  const now = performance.now();
  const prevMs = smoothLastMs.get(target);
  smoothLastMs.set(target, now);
  // Measure frame dt directly from performance.now(): @react-three/handle mixes event.timeStamp
  // (ms) on state.first with clock.getElapsedTime() (s) on subsequent frames, so state.delta.time
  // is negative on frame 2 and in seconds (not ms) thereafter.
  const dtSeconds = prevMs != null && now > prevMs
    ? Math.max(1 / 1000, Math.min(0.1, (now - prevMs) / 1000))
    : 1 / 72;
  target.userData.laserGrabSmoothing = active ? smoothingAmount : 0;
  target.userData.laserGrabDt = dtSeconds;
  target.userData.laserGrabSmoothingApplied = false;
  if (!active || state.first) {
    return apply(state, target);
  }
  smoothPrevPos.copy(target.position);
  smoothPrevQuat.copy(target.quaternion);
  smoothPrevScale.copy(target.scale);
  const result = apply(state, target);
  if (target.userData.laserGrabSmoothingApplied) {
    return result;
  }
  applyLaserGrabSmoothing(
    target,
    smoothPrevPos,
    smoothPrevQuat,
    smoothingAmount,
    dtSeconds,
    smoothPrevScale,
  );
  return result;
}

export function withOneHandScale<T>(
  apply: (state: HandleState<unknown>, target: THREE.Object3D) => T,
  stores: Map<string, HandleStore<unknown>>,
  measure: OneHandScaleMeasure,
  /** Let the renderer carry the window with the grabbing controller ({@link setRenderFollow}). */
  renderFollow = false,
  /** Apply the global laser-grab smoothing setting. Disable for rigid wrist dragging. */
  smoothLaserGrab = true,
): (state: HandleState<unknown>, target: THREE.Object3D) => T | undefined {
  return (state, target) => {
    if (state.first) dropSession(target);
    const pointers = state.current.pointerAmount;
    const store = state.last || (pointers !== 1 && pointers !== 2)
      ? undefined
      : storeFor(stores.values(), state);
    if (store != null && pointers === 2) {
      // Two hands: no trigger resize, but the renderer still carries the window, in the frame
      // spanning both grab points, so a second hand joining or leaving does not jump it.
      dropSession(target);
      const [first, second] = store.inputState.keys();
      const firstGrabber = grabPointers.get(first);
      const secondGrabber = grabPointers.get(second);
      const isLaser = firstGrabber?.space === "ray" || secondGrabber?.space === "ray";
      const smoothAmount = smoothLaserGrab && isLaser ? getSetting("grabSmoothing") : 0;
      setRenderFollow(
        target,
        renderFollow ? firstGrabber : undefined,
        store.inputState.get(first),
        { grabber: secondGrabber, input: store.inputState.get(second) },
        smoothAmount,
      );
      return applyWithOptionalLaserSmoothing(state, target, apply, smoothAmount);
    }
    const pointerId = store?.inputState.keys().next().value;
    const grabber = pointerId == null ? undefined : grabPointers.get(pointerId);
    if (store == null || pointerId == null || grabber == null) {
      dropSession(target);
      const follow = getRenderTrackingFollow<CarryFollow>(target);
      if (state.last && follow != null) {
        delete target.userData.laserGrabSmoothing;
        delete target.userData.laserGrabDt;
        delete target.userData.laserGrabSmoothingApplied;
        releaseCarried(state, target, follow, apply);
        return undefined;
      }
      const prevSmoothing = Number(target.userData.laserGrabSmoothing) || 0;
      setRenderFollow(target, undefined);
      if (state.last && prevSmoothing > 0) {
        const result = applyWithOptionalLaserSmoothing(
          state,
          target,
          apply,
          prevSmoothing,
        );
        delete target.userData.laserGrabSmoothing;
        delete target.userData.laserGrabDt;
        delete target.userData.laserGrabSmoothingApplied;
        return result;
      }
      delete target.userData.laserGrabSmoothing;
      delete target.userData.laserGrabDt;
      delete target.userData.laserGrabSmoothingApplied;
      return apply(state, target);
    }
    let session = sessions.get(target);
    if (session?.pointerId !== pointerId) {
      dropSession(target);
      scalingPointers.delete(pointerId);
      session = { pointerId, armed: false };
      sessions.set(target, session);
    }
    const down = triggerValue(grabber.inputSource) >= TRIGGER_DOWN;
    if (session.active == null) {
      if (!down) session.armed = true;
      else if (session.armed && readHand(grabber.hand, store.inputState.get(pointerId))) {
        target.updateWorldMatrix(true, true);
        const center = measure.center(boxCenter).clone();
        const initialWidth = measure.width();
        session.active = {
          distance: handPosition.distanceTo(center),
          center,
          scale: target.scale.clone(),
          width: initialWidth,
          stickLog: 0,
          widthSpring: spring.create(initialWidth),
          lastMs: performance.now(),
        };
        scalingPointers.add(pointerId);
        pulseHand(grabber.hand, "click");
      }
    }
    const active = session.active;
    const smoothAmount = smoothLaserGrab && grabber.space === "ray"
      ? getSetting("grabSmoothing")
      : 0;
    // While resizing the window holds still as the hand moves, so it must not follow the hand.
    // A laser-smoothed carry stays carried: the scene holds it rigid to the hand and the
    // presenters smooth the carry's frame on their own display-rate frames (`smoothing`).
    setRenderFollow(
      target,
      renderFollow && active == null ? grabber : undefined,
      store.inputState.get(pointerId),
      undefined,
      smoothAmount,
    );
    if (active == null) {
      const result = applyWithOptionalLaserSmoothing(state, target, apply, smoothAmount);
      latchCarryOffset(target);
      return result;
    }
    delete target.userData.laserGrabSmoothing;
    delete target.userData.laserGrabDt;
    delete target.userData.laserGrabSmoothingApplied;
    if (!down) {
      session.active = undefined;
      scalingPointers.delete(pointerId);
      resizedTargets.add(target);
    } else if (readHand(grabber.hand, store.inputState.get(pointerId))) {
      const now = performance.now();
      const dt = Math.max(0, Math.min(0.1, (now - active.lastMs) / 1000));
      active.lastMs = now;
      const distance = handPosition.distanceTo(active.center);
      const handWidth = active.width *
        Math.exp((active.distance - distance) * ONE_HAND_SCALE_RATE);
      active.stickLog = advanceStickScale(
        active.stickLog,
        readGrabPointerStickY(pointerId),
        dt,
        handWidth,
      );
      const width = oneHandScaledWidth(
        active.width * Math.exp(active.stickLog),
        active.distance,
        distance,
      );
      const resizeSmoothTime = 0.02 + 0.06 * smoothAmount;
      spring.damp(active.widthSpring, width, resizeSmoothTime, dt);
      const clampedSmoothedWidth = Math.max(
        ONE_HAND_SCALE_MIN_WIDTH,
        Math.min(ONE_HAND_SCALE_MAX_WIDTH, active.widthSpring.value),
      );
      target.scale.copy(active.scale).multiplyScalar(clampedSmoothedWidth / active.width);
    }
    store.save();
    return undefined;
  };
}

/**
 * A single-handed grab moves the window rigidly with the controller (damped, so it trails at the
 * hand's speed). Tagging it lets the decoupled renderer re-pose it from its own fresh controller
 * pose like the wrist menu, instead of at the worker's frame rate and older pose. Hinged and
 * resizing windows do not move with the hand and are left untagged.
 */
type GrabInput = {
  pointerWorldOrigin: THREE.Vector3;
  pointerWorldQuaternion: THREE.Quaternion;
  pointerWorldPoint: THREE.Vector3;
};

function setRenderFollow(
  target: THREE.Object3D,
  grabber: GrabPointer | undefined,
  input?: GrabInput,
  second?: { grabber: GrabPointer | undefined; input: GrabInput | undefined },
  smoothing = 0,
): void {
  const secondSpace = second?.grabber?.space;
  if (
    grabber?.space == null || input == null ||
    (second != null && (secondSpace == null || second.input == null))
  ) {
    setRenderTrackingFollow(target, undefined);
    return;
  }
  const space = `${grabber.hand}-${grabber.space}` as const;
  const pairSpace = second?.grabber == null || secondSpace == null
    ? undefined
    : `${second.grabber.hand}-${secondSpace}` as const;
  let follow = getRenderTrackingFollow<CarryFollow>(target);
  if (follow?.space !== space || follow.pair?.space !== pairSpace || follow.releasing) {
    const holders = [grabber.pointer, second?.grabber?.pointer];
    const created = {
      space,
      pose: new THREE.Matrix4(),
      releasing: false,
      // A grab can end without a last apply (capture dropped), so check a pointer still holds
      // it; a release in progress stays carried until it lands.
      active: () =>
        created.releasing || holders.some((pointer) => pointer?.getPointerCapture() != null),
    } as unknown as CarryFollow;
    follow = created;
    setRenderTrackingFollow(target, follow);
    // Clear any in-flight FOLLOWRELEASE freeze on presenters so a fast regrab starts immediately
    // instead of sticking at the previous release pose until FOLLOW_FREEZE_MAX_MS expires.
    notifyFollowStart({ space, pairSpace });
  }
  follow.releasing = false;
  follow.smoothing = smoothing > 0 ? smoothing : undefined;
  follow.relativeCarry = smoothing > 0 && getSetting("grabCarryMode") === "relative"
    ? true
    : undefined;
  // The poses this apply placed the window from, not a later sample of the controllers.
  const pose = poseOf(input, firstPose, grabber);
  if (second == null || pairSpace == null) {
    follow.pair = undefined;
    (follow.pose as unknown as THREE.Matrix4).copy(pose);
    return;
  }
  const otherPose = poseOf(second.input!, secondPose, second.grabber!);
  const pair: FollowPair = {
    space: pairSpace,
    // Each grab point in its pointer's own space: fixed while the grab holds (frozen points).
    points: [
      grabPoint(input, pose),
      grabPoint(second.input!, otherPose),
    ],
  };
  follow.pair = pair;
  const frame = followFrame(
    { [space]: pose.elements, [pairSpace]: otherPose.elements },
    space,
    pair,
    follow.pose as unknown as Parameters<typeof followFrame>[3],
  );
  // Grab points on top of each other: hold the window on the first hand instead.
  if (frame == null) {
    follow.pair = undefined;
    (follow.pose as unknown as THREE.Matrix4).copy(pose);
  }
}

const firstPose = new THREE.Matrix4();
const secondPose = new THREE.Matrix4();
const grabPointHelper = new THREE.Matrix4();

/**
 * The grabbing pointer's pose in its render anchor's frame. A grab ray hangs from the laser's
 * offset ({@link laserOffsetMatrix}), but its anchor is the controller tip the renderer re-poses.
 */
function poseOf(input: GrabInput, target: THREE.Matrix4, grabber: GrabPointer): THREE.Matrix4 {
  if (grabber.anchorPose?.(target)) return target;
  target.compose(input.pointerWorldOrigin, input.pointerWorldQuaternion, UNIT_SCALE);
  if (grabber.space !== "ray") return target;
  return target.multiply(laserOffsetMatrix(grabber.hand, laserOffset).invert());
}

const laserOffset = new THREE.Matrix4();

function grabPoint(input: GrabInput, pose: THREE.Matrix4): number[] {
  return input.pointerWorldPoint.clone().applyMatrix4(grabPointHelper.copy(pose).invert())
    .toArray();
}

const UNIT_SCALE = new THREE.Vector3(1, 1, 1);
const releaseShift = new THREE.Matrix4();
const releaseParent = new THREE.Matrix4();
const releaseLocal = new THREE.Matrix4();
const releaseHelper = new THREE.Matrix4();

type CarryFollow = RenderTrackingFollow & {
  releasing: boolean;
  /** The window in the pointer's frame (`pose⁻¹ × window`), fixed while the grab holds. */
  latched?: THREE.Matrix4;
};

const latchWorld = new THREE.Matrix4();
const latchInverse = new THREE.Matrix4();
const shiftRayDir = new THREE.Vector3();

/**
 * A one-hand carry holds the window rigid to the pointer, yet re-measuring the offset every apply
 * (`pose⁻¹ × window`) gave 0.7 mm median, up to 4 mm of noise, proportional to hand speed: the
 * window and the pointer pose come from samples a few ms apart. The presenters carry the window
 * on that offset, so the noise showed as jitter and jumps. Measure it once and keep the window on
 * it by deriving `pose` from the window; push/pull shifts the latched offset directly along the
 * ray ({@link shiftCarryOffsetAlongRay}) instead of re-measuring.
 */
function latchCarryOffset(target: THREE.Object3D): void {
  const follow = getRenderTrackingFollow<CarryFollow>(target);
  if (follow == null || follow.pair != null || follow.releasing) return;
  target.updateWorldMatrix(true, false);
  latchWorld.copy(target.matrixWorld);
  const pose = follow.pose as unknown as THREE.Matrix4;
  if (follow.latched == null) {
    follow.latched = new THREE.Matrix4().copy(pose).invert().multiply(latchWorld);
    stampCarryPush(follow, target);
    return;
  }
  if (Math.abs(follow.latched.determinant()) < 1e-12) return;
  pose.copy(latchWorld).multiply(latchInverse.copy(follow.latched).invert());
  stampCarryPush(follow, target);
}

/**
 * Shifts a carried window's latched offset directly along the grabbing ray by `distance` metres
 * (positive away from the hand), avoiding noisy full re-measurement while pushing/pulling with
 * the thumbstick or scroll wheel.
 */
export function shiftCarryOffsetAlongRay(
  target: THREE.Object3D | null | undefined,
  pointerId: number,
  distance: number,
): void {
  if (target == null || !Number.isFinite(distance) || distance === 0) return;
  const follow = getRenderTrackingFollow<CarryFollow>(target);
  if (follow == null || follow.pair != null || follow.releasing || follow.latched == null) return;
  const grabber = grabPointers.get(pointerId);
  shiftRayDir.set(0, 0, -1);
  if (grabber?.space === "ray") {
    shiftRayDir.transformDirection(laserOffsetMatrix(grabber.hand, laserOffset));
  }
  const e = follow.latched.elements;
  e[12] += shiftRayDir.x * distance;
  e[13] += shiftRayDir.y * distance;
  e[14] += shiftRayDir.z * distance;
}

/**
 * Publishes the current anchor-local push/pull velocity (m/s) on a carried object so
 * `overlayRenderOwner` extrapolates smooth 120 Hz motion between scene worker packets.
 */
export function setCarryPushVelocity(
  target: THREE.Object3D | null | undefined,
  pointerId: number,
  speedMetersPerSecond: number,
): void {
  if (target == null) return;
  const follow = getRenderTrackingFollow<CarryFollow>(target);
  if (follow == null || follow.pair != null || follow.releasing) return;
  if (!Number.isFinite(speedMetersPerSecond) || Math.abs(speedMetersPerSecond) < 1e-4) {
    follow.pushVelocity = undefined;
    return;
  }
  const grabber = grabPointers.get(pointerId);
  shiftRayDir.set(0, 0, -1);
  if (grabber?.space === "ray") {
    shiftRayDir.transformDirection(laserOffsetMatrix(grabber.hand, laserOffset));
  }
  // Transform into world space using the carry's current pose so `overlayRenderOwner` can
  // integrate smooth 120 Hz velocity directly in world space with zero packet-timing sawtooth.
  shiftRayDir.transformDirection(follow.pose);
  follow.pushVelocity = [
    shiftRayDir.x * speedMetersPerSecond,
    shiftRayDir.y * speedMetersPerSecond,
    shiftRayDir.z * speedMetersPerSecond,
  ];
}

/**
 * Latches a carried window where it now is, after something other than the hand turned or moved it
 * mid-grab (shake-to-face). Without this the presenters keep carrying it, and land it on release,
 * at the old offset. `follow.pose` is the frame the last apply placed the window from, so the new
 * offset is exact; measuring it at the next apply had millimetres of noise, which the push timeline
 * took for a push, and a release then waited for that to be replayed.
 */
export function relatchCarryOffset(target: THREE.Object3D): void {
  const follow = getRenderTrackingFollow<CarryFollow>(target);
  if (follow?.latched == null) return;
  const pose = follow.pose as unknown as THREE.Matrix4;
  if (Math.abs(pose.determinant()) < 1e-12) {
    follow.latched = undefined;
    return;
  }
  target.updateWorldMatrix(true, false);
  follow.latched.copy(pose).invert().multiply(target.matrixWorld);
}

/**
 * Lets go of a carried window. The renderer showed it on the controller pose of its last frame;
 * applying the worker's final grab state instead would jump it, and the renderer would carry it
 * on with the hand until that scene arrived (an overshoot). So the renderer freezes it at that
 * last pose and returns it, and the final apply runs only then, shifted onto that pose. The window
 * stays tagged, and thus frozen, meanwhile.
 */
function releaseCarried<T>(
  state: HandleState<unknown>,
  target: THREE.Object3D,
  follow: CarryFollow,
  apply: (state: HandleState<unknown>, target: THREE.Object3D) => T,
): void {
  follow.releasing = true;
  // Flush the final `follow.latched` offset to displayOverlayHost BEFORE sending FOLLOWRELEASE
  // (FIFO ordered) so `entry.targetLocal` matches `follow.latched` even mid-push/pull, avoiding
  // a 1-frame (~27 mm) landing mismatch on release.
  syncDisplaysNow();
  // The offset the presenters were shipped (`pose⁻¹ × window`), not `latched`: the worker's own
  // smoothing moves the window off the latch while pushing, and the presenters pin and answer
  // against what they were sent, so landing on `latched` snapped by that difference.
  target.updateWorldMatrix(true, false);
  const shippedLocal = new THREE.Matrix4().copy(follow.pose as unknown as THREE.Matrix4).invert()
    .multiply(target.matrixWorld);
  requestFollowRelease({
    space: follow.space,
    pair: follow.pair,
    smoothing: follow.smoothing,
    push: follow.push,
  }, (
    shown,
  ) => {
    // Grabbed again before the answer: that grab owns the window now.
    if (getRenderTrackingFollow(target) !== follow || !follow.releasing || !state.last) return;
    // Only a laser-smoothed carry lands on its latch: its worker pose follows the smoothed window,
    // so shifting the unsmoothed state overshoots. Rigid carries (the wrist menu) keep the shift.
    // (`latched` may be unset: the window was just turned, and `shippedLocal` has that turn.)
    if (shown != null && follow.pair == null && follow.smoothing) {
      landOnLatch(state, target, shown, shippedLocal);
    } else if (shown != null) shiftGrabState(state, target, shown, follow.pose);
    setRenderTrackingFollow(target, undefined);
    // The release apply stays rigid too, so the window lands exactly on the shifted pose.
    target.userData.renderTrackingRelease = true;
    try {
      apply(state, target);
    } finally {
      delete target.userData.renderTrackingRelease;
    }
    syncDisplaysNow();
  });
}

/**
 * Lands a one-hand carry at `shown × latched`: the pointer frame its presenter (the renderer, or
 * the display host for a smoothed screen) pinned it with, times the fixed carry offset, which is
 * exactly where that presenter stopped it. Shifting the
 * grab state instead ({@link shiftGrabState}) moved the *unsmoothed* handle state by the motion
 * from the worker's pointer frame, which a laser-smoothed carry derives from the smoothed window:
 * the landing then carried the worker's smoothing lag on top and overshot, a snap on release.
 */
function landOnLatch(
  state: HandleState<unknown>,
  target: THREE.Object3D,
  shown: ArrayLike<number>,
  latched: THREE.Matrix4,
): void {
  const current = state.current as unknown as {
    position: THREE.Vector3;
    quaternion: THREE.Quaternion;
    scale: THREE.Vector3;
  };
  target.parent?.updateWorldMatrix(true, false);
  releaseParent.copy(target.parent?.matrixWorld ?? releaseHelper.identity()).invert();
  releaseLocal.fromArray(shown as number[]).multiply(latched).premultiply(releaseParent);
  const scale = current.scale.clone();
  releaseLocal.decompose(current.position, current.quaternion, current.scale);
  current.scale.copy(scale);
}

/** Moves the grab state by the rigid motion from the worker's controller pose to `shown`. */
function shiftGrabState(
  state: HandleState<unknown>,
  target: THREE.Object3D,
  shown: ArrayLike<number>,
  workerPose: THREE.Matrix4,
): void {
  releaseShift.fromArray(shown as number[]).multiply(releaseHelper.copy(workerPose).invert());
  const current = state.current as unknown as {
    position: THREE.Vector3;
    quaternion: THREE.Quaternion;
    scale: THREE.Vector3;
  };
  // The grab state is in the target's parent frame; the shift is a world-space rigid motion.
  target.parent?.updateWorldMatrix(true, false);
  releaseParent.copy(target.parent?.matrixWorld ?? releaseHelper.identity());
  releaseLocal.compose(current.position, current.quaternion, current.scale)
    .premultiply(releaseParent)
    .premultiply(releaseShift)
    .premultiply(releaseParent.invert());
  releaseLocal.decompose(current.position, current.quaternion, current.scale);
}
