/** Like `classes/sceneActors/objectActor.tsx` without a scene, for hubs that have no renderer. */
import { type ActorId, actorState, PostMan } from "@petplay/submodules/stageforge/mod.ts";
import {
  connectDisplayDelegate,
  createOwnedDisplayDelegate,
  type DisplayDelegate,
  type DisplayPose,
} from "@petplay/classes/sharedScene/displayDelegate.ts";
import type { StartObject } from "@petplay/classes/sceneActors/protocol.ts";
import { dismissSceneActor } from "@petplay/classes/sceneActors/dismiss.ts";
import { VERSION } from "./version.ts";

type Snapshot = { start: StartObject; pose: DisplayPose };
let started: StartObject | null = null;
let delegate: DisplayDelegate | null = null;

async function start(payload: StartObject, pose?: DisplayPose) {
  started = payload;
  await delegate?.dispose();
  delegate = payload.owner
    ? await connectDisplayDelegate(payload.owner as ActorId)
    : createOwnedDisplayDelegate(
      "fixture",
      pose ?? { position: [0, 1, 0], orientation: [0, 0, 0, 1], scale: [1, 1, 1] },
      { canGrab: () => true },
    );
  await delegate.ready;
  return { delegate: delegate.actorId };
}

new PostMan(actorState({ name: "fixture" }), {
  START: (payload: StartObject) => start(payload),
  SETOWNER: async (payload: { owner: string; reconnect: boolean }) => {
    started!.owner = payload.owner;
    if (payload.reconnect) await start(started!);
    return true;
  },
  MOVE: async (position: [number, number, number]) => {
    const { ok } = await delegate!.beginGrab();
    if (ok) delegate!.endGrab({ ...delegate!.snapshot().pose, position });
    return ok;
  },
  DISMISS_ME: () => dismissSceneActor(),
  STATUS: () => ({
    version: VERSION,
    delegate: delegate?.actorId ?? null,
    pose: delegate?.snapshot().pose ?? null,
  }),
  __SNAPSHOT__: (): Snapshot | null =>
    started && delegate && { start: started, pose: delegate.snapshot().pose },
  __RESTORE__: async (snapshot: Snapshot | null) => {
    if (snapshot) await start(snapshot.start, snapshot.pose);
    return true;
  },
});
