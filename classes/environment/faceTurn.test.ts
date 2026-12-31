import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { defaultApply, type HandleState } from "@pmndrs/handle";
import * as THREE from "three";
import {
  FACE_TURN_MS,
  finishReleasedTurns,
  finishTurnOnRelease,
  isFaceTurning,
  MAX_TURN_STEP_MS,
  startFaceTurn,
  stepFaceTurn,
  stepReleasedTurns,
} from "./faceTurn.ts";

const head = { position: new THREE.Vector3(0, 1.6, 0), quaternion: new THREE.Quaternion() };

function scene() {
  const parent = new THREE.Group();
  parent.position.set(0.5, 0, 0);
  parent.rotation.y = 0.3;
  const target = new THREE.Group();
  target.position.set(0, 1.2, -2);
  target.rotation.set(0.4, -1.1, 0.25);
  parent.add(target);
  const calls: { last: boolean; facing: number }[] = [];
  const owner = {};
  const apply = finishTurnOnRelease(
    (state, object) => {
      defaultApply(state, object);
      calls.push({ last: state.last, facing: facing(target) });
    },
    owner,
    () => target,
    () => head,
  );
  return { target, calls, owner, apply };
}

/** 1 when the window's front points at the head. */
function facing(target: THREE.Object3D): number {
  target.updateWorldMatrix(true, false);
  const front = new THREE.Vector3(0, 0, 1)
    .applyQuaternion(target.getWorldQuaternion(new THREE.Quaternion()));
  return front.dot(
    head.position.clone().sub(target.getWorldPosition(new THREE.Vector3())).normalize(),
  );
}

function grabState(
  target: THREE.Object3D,
  phase: "first" | "last" | "cancelled",
): HandleState<unknown> {
  const current = {
    time: 0,
    pointerAmount: 1,
    position: target.position.clone(),
    quaternion: target.quaternion.clone(),
    rotation: target.rotation.clone(),
    scale: target.scale.clone(),
  };
  return {
    event: phase === "cancelled" ? undefined : {},
    initial: current,
    current,
    offset: current,
    first: phase === "first",
    last: phase !== "first",
    memo: undefined,
    cancel: () => {},
  } as unknown as HandleState<unknown>;
}

Deno.test("a window let go mid-turn turns all the way, and only then ends its grab", () => {
  const { target, calls, owner, apply } = scene();
  startFaceTurn(target, 0);
  stepFaceTurn(target, target, head, FACE_TURN_MS * 0.2);
  assert(facing(target) < 0.99, "still turning");
  apply(grabState(target, "last"), target);
  stepReleasedTurns({}, () => head, FACE_TURN_MS); // another box's frame leaves it alone
  for (let ms = 60; ms <= FACE_TURN_MS * 2; ms += 20) {
    stepReleasedTurns(owner, () => head, ms);
  }
  assert(calls.length > 5, "eased round");
  assertEquals(calls.filter((call) => call.last).length, 1);
  assert(calls[calls.length - 1].last);
  assertAlmostEquals(calls[calls.length - 1].facing, 1, 1e-6);
  assertAlmostEquals(facing(target), 1, 1e-6);
});

Deno.test("a release without a turn ends the grab at once", () => {
  const { target, calls, apply } = scene();
  apply(grabState(target, "last"), target);
  assertEquals(calls.map((call) => call.last), [true]);
});

Deno.test("grabbing it again ends the first grab, and the turn goes on", () => {
  const { target, calls, owner, apply } = scene();
  startFaceTurn(target, 0);
  stepFaceTurn(target, target, head, FACE_TURN_MS * 0.2);
  apply(grabState(target, "last"), target);
  apply(grabState(target, "first"), target);
  assertEquals(calls.map((call) => call.last), [false, true, false]);
  assert(isFaceTurning(target));
  stepReleasedTurns(owner, () => head, FACE_TURN_MS);
  assertEquals(calls.length, 3); // the new grab steps it now
  stepFaceTurn(target, target, head, Infinity);
  assertAlmostEquals(facing(target), 1, 1e-6);
});

Deno.test("a stall pauses the turn instead of snapping the window round", () => {
  const paused = scene().target, smooth = scene().target;
  startFaceTurn(paused, 0);
  stepFaceTurn(paused, paused, head, FACE_TURN_MS * 5);
  startFaceTurn(smooth, 0);
  stepFaceTurn(smooth, smooth, head, MAX_TURN_STEP_MS);
  assert(isFaceTurning(paused));
  assertAlmostEquals(paused.quaternion.angleTo(smooth.quaternion), 0, 1e-6);
});

Deno.test("a cancelled grab, or a window going away, finishes the turn at once", () => {
  const cancelled = scene();
  startFaceTurn(cancelled.target, 0);
  cancelled.apply(grabState(cancelled.target, "cancelled"), cancelled.target);
  assertEquals(cancelled.calls.map((call) => call.last), [false, true]);
  assertAlmostEquals(cancelled.calls[1].facing, 1, 1e-6);

  const gone = scene();
  startFaceTurn(gone.target, 0);
  gone.apply(grabState(gone.target, "last"), gone.target);
  finishReleasedTurns(gone.owner, head);
  assertEquals(gone.calls.map((call) => call.last), [false, true]);
  assertAlmostEquals(gone.calls[1].facing, 1, 1e-6);
});
