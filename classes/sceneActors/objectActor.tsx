/**
 * The whole actor for one shared object (`sharedObject.tsx`): call {@link runObjectActor} from the
 * entry module of a folder and run it with `deno task actor run <folder>`. `petplay/sceneActors.ts`
 * starts it here as the owner, and in the PetPlays it is shared with as a copy that follows it.
 *
 * What everyone has the same of is shared state, all of it: where the object is and who holds it
 * (`sharedPlace.ts`), and what the app shares itself (`sharedState.ts`).
 *
 * It is one way to put `sceneSource.tsx` and the shared states together, not a requirement:
 * `sceneActors` runs any actor that answers `START` and `SETOWNER` like this one.
 */
import type React from "react";
import * as THREE from "three";
import {
  type ActorId,
  actorState,
  PostMan,
  type SharedState,
} from "../../submodules/stageforge/mod.ts";
import { type DisplayPose, localParticipantName } from "../sharedScene/displayDelegate.ts";
import { matrixPose, poseMatrix } from "../sharedScene/worldPose.ts";
import { placeInFrontOfGaze } from "../environment/gazePlacement.ts";
import { createSceneSource, sceneHost, sceneOrigin, WorldSpace } from "./sceneSource.tsx";
import { LockedMarks, lockedMarks } from "./lockedMark.tsx";
import { SharedObject } from "./sharedObject.tsx";
import { SharedPlace } from "./sharedPlace.ts";
import type { StartObject } from "./protocol.ts";

/** Frames that cover the replay of someone else's motion (`poseSmoothing.ts`, 200 ms at most). */
const FOLLOW_FRAMES = 30;
/** For React to draw a change of the app's own state. */
const STATE_FRAMES = 4;
/** `START` waits this long for the owner's state, to report a `View` that fails. */
const FIRST_STATE_MS = 5000;

/** A pose in another frame: both matrices are frame → room. */
function rebase(pose: DisplayPose, from: number[] | null, to: number[] | null): DisplayPose {
  const matrix = poseMatrix(pose);
  if (from) matrix.premultiply(new THREE.Matrix4().fromArray(from));
  if (to) matrix.premultiply(new THREE.Matrix4().fromArray(to).invert());
  return matrixPose(matrix);
}

/** In reach in front of the head, facing it, upright. */
function inFront(): DisplayPose {
  const head = sceneHost()?.headPose;
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  placeInFrontOfGaze(
    new THREE.Vector3(...(head?.position ?? [0, 1.5, 0])),
    new THREE.Quaternion(...(head?.quaternion ?? [0, 0, 0, 1])),
    0.7,
    -0.25,
    position,
    quaternion,
  );
  const yaw = new THREE.Euler().setFromQuaternion(quaternion, "YXZ").y;
  quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
  const room = matrixPose(
    new THREE.Matrix4().compose(position, quaternion, new THREE.Vector3(1, 1, 1)),
  );
  return rebase(room, null, sceneOrigin() as number[] | null);
}

export function runObjectActor({ name, size, View, shared }: {
  name: string;
  /** The box it is grabbed by, in metres, centred on its origin. */
  size: readonly [number, number, number];
  View: React.ComponentType;
  /** What everyone has the same of besides its place (`sharedState.ts`). */
  // deno-lint-ignore no-explicit-any
  shared?: SharedState<any, any, any>;
}): void {
  let started: StartObject | null = null;
  const place = new SharedPlace();
  const scene = createSceneSource({
    // Stays where it is in the room when the world's coordinates come or go.
    onOriginKnown: (before, after) => {
      if (!place.state.isOwner) return;
      place.moveTo(rebase(place.snapshot().pose, before, after));
    },
  });
  place.subscribe(() => scene.wake(FOLLOW_FRAMES));
  shared?.subscribe(() => scene.wake(STATE_FRAMES));

  function follow(owner: string | null): void {
    if (owner?.startsWith("displayDelegate@")) {
      throw new Error("its owner's PetPlay is older than this one; both need the same version");
    }
    const name = localParticipantName();
    place.start({ owner: owner as ActorId | null, name, pose: inFront });
    shared?.start({ owner: owner as ActorId | null, name });
  }

  async function start(payload: StartObject): Promise<void> {
    started = payload;
    await scene.start(payload.webxr, payload.sourceId);
    follow(payload.owner);
    // A copy is nothing until it knows what its owner has.
    const shown = Promise.all([place.ready, shared?.whenReady()]).then(() =>
      scene.render(
        <WorldSpace>
          <SharedObject delegate={place} size={size}>
            <View />
          </SharedObject>
          <LockedMarks />
        </WorldSpace>,
      )
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      shown,
      new Promise<void>((resolve) => timer = setTimeout(resolve, FIRST_STATE_MS)),
    ]).finally(() => clearTimeout(timer));
    shown.catch((error) => console.error(`[${name}]`, error));
  }

  new PostMan(actorState({ name, place: place.state, ...(shared ? { shared } : {}) }), {
    ...scene.handlers,
    START: async (payload: StartObject) => {
      // Copies know this address: who is started cannot be started again.
      if (started) throw new Error("already started");
      await start(payload);
    },
    /** The owner has another address now. */
    SETOWNER: (payload: { owner: string }) => {
      if (!started) throw new Error("not started");
      started.owner = payload.owner;
      follow(payload.owner);
      return true;
    },
    /** Puts it in front of this user. */
    BRING: () => place.moveTo(inFront()),
    STATUS: () => ({
      name,
      owner: started?.owner ?? null,
      pose: place.state.ready ? place.snapshot().pose : null,
      heldBy: place.snapshot().grab?.name ?? null,
      shared: shared?.get() ?? null,
      people: place.state.people.map(({ name }) => name),
      connected: place.state.connected,
      lockedMarks: lockedMarks(),
      worldKnown: sceneOrigin() !== null,
      scene: scene.stats(),
    }),
    // The shared states are kept by Stageforge.
    __SNAPSHOT__: () => started,
    __RESTORE__: async (kept: StartObject | null) => {
      if (kept) await start(kept);
      return true;
    },
    __SHUTDOWN__: async () => {
      await place.dispose();
      scene.stop();
    },
  });
}
