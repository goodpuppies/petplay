/**
 * The whole actor for one shared object (`sharedObject.tsx`): call {@link runObjectActor} from the
 * entry module of a folder and run it with `deno task actor run <folder>`. `petplay/sceneActors.ts`
 * starts it here as the owner, and in the PetPlays it is shared with as a replica that follows it.
 *
 * It is one way to put `sceneSource.tsx` and `displayDelegate.ts` together, not a requirement:
 * `sceneActors` runs any actor that answers `START` and `SETOWNER` like this one.
 */
import type React from "react";
import * as THREE from "three";
import { type ActorId, actorState, PostMan } from "../../submodules/stageforge/mod.ts";
import {
  connectDisplayDelegate,
  createOwnedDisplayDelegate,
  type DisplayDelegate,
  type DisplayPose,
} from "../sharedScene/displayDelegate.ts";
import { matrixPose, poseMatrix } from "../sharedScene/worldPose.ts";
import { placeInFrontOfGaze } from "../environment/gazePlacement.ts";
import { createSceneSource, sceneHost, sceneOrigin, WorldSpace } from "./sceneSource.tsx";
import { SharedObject } from "./sharedObject.tsx";
import type { StartedObject, StartObject } from "./protocol.ts";

/** Frames that cover the replay of someone else's motion (`poseSmoothing.ts`, 200 ms at most). */
const FOLLOW_FRAMES = 30;

type Snapshot = { start: StartObject; pose: DisplayPose | null };

/** A pose in another frame: both matrices are frame → room. */
function rebase(pose: DisplayPose, from: number[] | null, to: number[] | null): DisplayPose {
  const matrix = poseMatrix(pose);
  if (from) matrix.premultiply(new THREE.Matrix4().fromArray(from));
  if (to) matrix.premultiply(new THREE.Matrix4().fromArray(to).invert());
  return matrixPose(matrix);
}

export function runObjectActor({ name, size, View }: {
  name: string;
  /** The box it is grabbed by, in metres, centred on its origin. */
  size: readonly [number, number, number];
  View: React.ComponentType;
}): void {
  let started: StartObject | null = null;
  let delegate: DisplayDelegate | null = null;
  let unsubscribe: (() => void) | null = null;
  const scene = createSceneSource({
    // Stays where it is in the room when the world's coordinates come or go.
    onOriginKnown: (before, after) => {
      if (delegate && !started?.owner) {
        void moveTo(rebase(delegate.snapshot().pose, before, after)).catch(console.error);
      }
    },
  });

  async function moveTo(pose: DisplayPose): Promise<boolean> {
    if (!delegate) return false;
    if (!(await delegate.beginGrab()).ok) return false;
    delegate.endGrab(pose);
    return true;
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

  async function connect(owner: string | null, pose: DisplayPose | null): Promise<StartedObject> {
    const next = owner
      ? await connectDisplayDelegate(owner as ActorId)
      : createOwnedDisplayDelegate(name, pose ?? inFront(), { canGrab: () => true });
    await next.ready;
    unsubscribe?.();
    const previous = delegate;
    delegate = next;
    unsubscribe = next.subscribe(() => scene.wake(FOLLOW_FRAMES));
    await scene.render(
      <WorldSpace>
        <SharedObject delegate={next} size={size}>
          <View />
        </SharedObject>
      </WorldSpace>,
    );
    await previous?.dispose();
    return { delegate: next.actorId };
  }

  async function start(payload: StartObject, pose: DisplayPose | null): Promise<StartedObject> {
    started = payload;
    await scene.start(payload.webxr, payload.sourceId);
    return await connect(payload.owner, pose);
  }

  new PostMan(actorState({ name }), {
    ...scene.handlers,
    START: (payload: StartObject) => start(payload, null),
    /** The owner is another delegate now. `reconnect` false: a replacement is about to follow it. */
    SETOWNER: async (payload: { owner: string; reconnect: boolean }) => {
      if (!started) throw new Error("not started");
      started.owner = payload.owner;
      if (payload.reconnect) await connect(payload.owner, null);
      return true;
    },
    /** Puts it in front of this user. */
    BRING: () => moveTo(inFront()),
    STATUS: () => ({
      name,
      owner: started?.owner ?? null,
      delegate: delegate?.actorId ?? null,
      pose: delegate?.snapshot().pose ?? null,
      heldBy: delegate?.snapshot().grab?.name ?? null,
      worldKnown: sceneOrigin() !== null,
      scene: scene.stats(),
    }),
    __SNAPSHOT__: (): Snapshot | null =>
      started && { start: started, pose: delegate?.snapshot().pose ?? null },
    __RESTORE__: async (snapshot: Snapshot | null) => {
      if (snapshot) await start(snapshot.start, snapshot.pose);
      return true;
    },
    __SHUTDOWN__: () => scene.stop(),
  });
}
