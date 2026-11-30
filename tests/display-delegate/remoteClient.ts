/** Headless renderer stand-in for the cross-hub test. All delegate calls run as local actors. */
import { type ActorId, actorState, PostMan } from "../../submodules/stageforge/mod.ts";
import {
  connectDisplayDelegate,
  createOwnedDisplayDelegate,
  type DisplayDelegate,
  type DisplayPose,
} from "../../classes/sharedScene/displayDelegate.ts";
import type { InstanceObjectsUpdate } from "../../classes/instanceManager.ts";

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
  },
  OBJECTS: () => objects,
  OWN: async () => {
    if (delegate) await delegate.dispose();
    delegate = createOwnedDisplayDelegate("screen", initial, { canGrab: () => true });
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
  CONNECT: async () => {
    const object = objects?.objects.find((object) => object.id === "screen");
    if (!object) throw new Error("No published display in manager directory");
    if (delegate) await delegate.dispose();
    delegate = await connectDisplayDelegate(object.delegate);
    return delegate.actorId;
  },
  BEGIN: () => delegate!.beginGrab(),
  MOVE_RELEASE: (pose: DisplayPose) => {
    delegate!.updateGrab(pose);
    delegate!.endGrab(pose);
    return { presented: delegate!.presentationPose() };
  },
  GET: () => delegate!.snapshot(),
  DISPOSE: async () => {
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
    await delegate?.dispose();
  },
});
