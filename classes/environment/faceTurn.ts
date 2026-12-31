/**
 * The turn a shake starts ({@link ShakeDetector} in `shakeToFace.ts`): a window eases round to face
 * the head, and always gets all the way there.
 *
 * Letting go mid-turn does not stop it. The grab's last apply, on which its owner saves or
 * publishes the pose, then waits until the window has turned ({@link finishTurnOnRelease}); a new
 * grab, or a second hand, takes the rest of the turn over.
 */
import type * as THREE from "three";
import type { HandleState } from "@pmndrs/handle";
import { faceViewer } from "./shakeToFace.ts";

export const FACE_TURN_MS = 200;
/**
 * The most one step advances the turn. A longer gap (a stall, a release waiting for the presenters
 * to say where they stopped) pauses it, where catching up would snap the window round.
 */
export const MAX_TURN_STEP_MS = 34;
/** A turn nobody stepped for this long (its release never landed) must not start a later grab. */
const STALE_MS = 1000;

/** Where the head is, in world space. */
export type HeadPose = { position: THREE.Vector3; quaternion: THREE.Quaternion };

type Apply<T> = (state: HandleState<unknown>, target: THREE.Object3D) => T;

type ReleasedTurn = {
  owner: object;
  box: THREE.Object3D;
  /** Hands the target's present pose to the grab's apply. */
  send: (last: boolean) => void;
};

const turns = new WeakMap<THREE.Object3D, { elapsedMs: number; lastMs: number; prevU: number }>();
/** Windows let go mid-turn, by grab target; each stays only until its turn is done. */
const released = new Map<THREE.Object3D, ReleasedTurn>();

export function startFaceTurn(target: THREE.Object3D, now: number): void {
  turns.set(target, { elapsedMs: 0, lastMs: now, prevU: 0 });
}

export function isFaceTurning(target: THREE.Object3D): boolean {
  return turns.has(target);
}

export function dropFaceTurn(target: THREE.Object3D): void {
  turns.delete(target);
}

export function dropStaleFaceTurn(target: THREE.Object3D, now: number): void {
  const turn = turns.get(target);
  if (turn != null && now - turn.lastMs > STALE_MS) turns.delete(target);
}

/** Turns `target` on to `now` (`Infinity` finishes the turn). Returns whether it moved. */
export function stepFaceTurn(
  target: THREE.Object3D,
  box: THREE.Object3D,
  head: HeadPose,
  now: number,
): boolean {
  const turn = turns.get(target);
  if (turn == null) return false;
  turn.elapsedMs += now === Infinity
    ? FACE_TURN_MS
    : Math.min(MAX_TURN_STEP_MS, Math.max(0, now - turn.lastMs));
  turn.lastMs = now;
  const t = Math.min(1, turn.elapsedMs / FACE_TURN_MS);
  const u = 1 - Math.pow(1 - t, 3);
  const fraction = t >= 1 ? 1 : (u - turn.prevU) / Math.max(1e-4, 1 - turn.prevU);
  turn.prevU = u;
  if (t >= 1) turns.delete(target);
  return fraction > 0 && faceViewer(target, box, head.position, head.quaternion, fraction);
}

/**
 * Wraps a grab's own `apply` so that a release mid-turn reaches it as one more move, and as the
 * last one only once the window has turned ({@link stepReleasedTurns}, every frame). `owner` is
 * whoever steps it. A grab that is cancelled rather than let go finishes its turn at once.
 */
export function finishTurnOnRelease<T>(
  apply: Apply<T>,
  owner: object,
  box: () => THREE.Object3D | null,
  head: () => HeadPose | null,
): Apply<T> {
  return (state, target) => {
    // Grabbed again: the grab before it ends here, and the new one carries the turn on.
    if (state.first) endRelease(target);
    const face = box();
    if (!state.last || !turns.has(target) || face == null) return apply(state, target);
    // The store reuses its state object for the next grab.
    const { event, initial, previous, current, delta, offset, memo, cancel } = state;
    const send = (last: boolean, pose = poseOf(target, current)) => {
      const rigid = target.userData.renderTrackingRelease;
      target.userData.renderTrackingRelease = true;
      try {
        return apply(
          {
            event,
            initial,
            previous,
            current: pose,
            delta,
            offset,
            first: false,
            last,
            memo,
            cancel,
          },
          target,
        );
      } finally {
        if (rigid === undefined) delete target.userData.renderTrackingRelease;
        else target.userData.renderTrackingRelease = rigid;
      }
    };
    const result = send(false, current);
    released.set(target, { owner, box: face, send });
    if (event == null) finishReleasedTurns(owner, head());
    return result;
  };
}

/** Advances the turns of windows `owner` let go of, and ends their grabs when they are done. */
export function stepReleasedTurns(owner: object, head: () => HeadPose | null, now: number): void {
  if (released.size === 0) return;
  for (const [target, release] of released) {
    if (release.owner !== owner) continue;
    const pose = head();
    if (pose == null) turns.delete(target);
    else stepFaceTurn(target, release.box, pose, now);
    if (turns.has(target)) release.send(false);
    else endRelease(target);
  }
}

/** Completes them at once: the window goes away, or its grab was cancelled. */
export function finishReleasedTurns(owner: object, head: HeadPose | null): void {
  stepReleasedTurns(owner, () => head, Infinity);
}

function endRelease(target: THREE.Object3D): void {
  const release = released.get(target);
  if (release == null) return;
  released.delete(target);
  release.send(true);
}

function poseOf(
  target: THREE.Object3D,
  current: HandleState<unknown>["current"],
): HandleState<unknown>["current"] {
  return {
    time: current.time,
    pointerAmount: current.pointerAmount,
    position: target.position.clone(),
    quaternion: target.quaternion.clone(),
    rotation: target.rotation.clone(),
    scale: target.scale.clone(),
  };
}
