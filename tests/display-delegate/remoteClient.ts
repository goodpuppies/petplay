/** Headless renderer stand-in for the cross-hub test. All delegate calls run as local actors. */
import { type ActorId, actorState, PostMan } from "../../submodules/stageforge/mod.ts";
import {
  createOwnedDisplayDelegate,
  type DisplayDelegate,
  type DisplayPose,
} from "../../classes/sharedScene/displayDelegate.ts";
import type { InstanceObjectsUpdate } from "../../classes/instanceManager.ts";

import { RemoteDisplays } from "../../classes/sharedScene/remoteDisplays.ts";

const remotes = new RemoteDisplays();
const active = () => delegate ?? remotes.list().find((entry) => entry.display)?.display?.delegate;
let manager: ActorId;
let delegate: DisplayDelegate | null = null;
let objects: InstanceObjectsUpdate | null = null;
const initial: DisplayPose = { position: [0, 1, 0], orientation: [0, 0, 0, 1], scale: [1, 1, 1] };
new PostMan(actorState({ name: "remoteDisplayTestClient" }), {
  CONFIGURE: (id: ActorId) => {
    manager = id;
    return true;
  },
  INSTANCE_OBJECTS: (update: InstanceObjectsUpdate) => {
    objects = update;
    remotes.update(update);
  },
  OBJECTS: () => objects,
  OWN: async () => {
    if (delegate) await delegate.dispose();
    delegate = createOwnedDisplayDelegate("screen", initial, {
      canGrab: () => true,
      content: {
        kind: "video",
        name: "Transport test",
        width: 1280,
        height: 720,
        widthMeters: 1,
        heightMeters: 0.5625,
      },
      acquireContent: async () => ({ code: "test-capability-code" }),
    });
    await delegate.ready;
    const status = await PostMan.PostMessage(
      { target: manager, type: "STATUS", payload: null },
      true,
    ) as { instanceId: string };
    await PostMan.PostMessage({
      target: manager,
      type: "PUBLISH",
      payload: {
        instanceId: status.instanceId,
        object: { id: "screen", kind: "display", delegate: delegate.actorId },
      },
    }, true);
    return delegate.actorId;
  },
  READY_REPLICA: async () => {
    await remotes.settled();
    const replica = active();
    if (!replica) throw new Error("No automatically constructed display replica");
    return replica.actorId;
  },
  REPLICAS: () => remotes.list().map((entry) => ({ id: entry.object.id, error: entry.error })),
  CONTENT: () => active()!.acquireContent(),
  RELEASE_CONTENT: async () => {
    await active()!.releaseContent();
    return true;
  },
  BEGIN: () => active()!.beginGrab(),
  MOVE_RELEASE: (pose: DisplayPose) => {
    active()!.updateGrab(pose);
    active()!.endGrab(pose);
    return { presented: active()!.presentationPose() };
  },
  GET: () => active()!.snapshot(),
  DISPOSE: async () => {
    await remotes.dispose();
    await delegate?.dispose();
    delegate = null;
    return true;
  },
  UNPUBLISH: async () => {
    const status = await PostMan.PostMessage(
      { target: manager, type: "STATUS", payload: null },
      true,
    ) as { instanceId: string };
    return await PostMan.PostMessage({
      target: manager,
      type: "UNPUBLISH",
      payload: { instanceId: status.instanceId, id: "screen" },
    }, true);
  },
  __SHUTDOWN__: async () => {
    await remotes.dispose();
    await delegate?.dispose();
  },
});
