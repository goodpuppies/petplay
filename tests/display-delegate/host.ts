import { type ActorId, actorState, PostMan } from "../../submodules/stageforge/mod.ts";
import {
  connectDisplayDelegate,
  createOwnedDisplayDelegate,
  type DisplayDelegate,
  type DisplayPose,
  setLocalParticipantName,
} from "../../classes/sharedScene/displayDelegate.ts";
import { Display } from "../../classes/sharedScene/display.ts";
let delegate: DisplayDelegate;
let wrapper: Display;
const pose: DisplayPose = { position: [0, 1, 0], orientation: [0, 0, 0, 1], scale: [1, 1, 1] };
new PostMan(actorState({ name: "displayTestHost" }), {
  OWN: async (options: boolean | { remote: boolean; grabLeaseMs?: number }) => {
    const { remote, grabLeaseMs } = typeof options === "boolean" ? { remote: options } : options;
    delegate = createOwnedDisplayDelegate("screen", pose, {
      ...(remote ? { canGrab: () => true } : {}),
      ...(grabLeaseMs ? { grabLeaseMs } : {}),
    });
    await delegate.ready;
    wrapper = new Display(delegate);
    return delegate.actorId;
  },
  CONNECT: async (id: ActorId) => {
    delegate = await connectDisplayDelegate(id);
    wrapper = new Display(delegate);
    return delegate.actorId;
  },
  WRAPPER_BEGIN: () => wrapper.beginGrab(),
  WRAPPER_STATE: () => ({ interaction: wrapper.state(), pose: wrapper.pose() }),
  WRAPPER_UPDATE: (pose: DisplayPose) => {
    wrapper.updateGrab(pose);
    return wrapper.pose();
  },
  WRAPPER_END: (pose: DisplayPose) => {
    wrapper.endGrab(pose);
    return wrapper.state();
  },
  BEGIN: () => delegate.beginGrab(),
  CANCEL_BEGIN: async () => {
    const result = delegate.beginGrab();
    delegate.endGrab();
    return await result;
  },
  CANCEL_AFTER_GRANT: async () => {
    const unsubscribe = delegate.subscribe(() => {
      if (delegate.snapshot().grab?.holder === delegate.actorId) {
        unsubscribe();
        delegate.endGrab();
      }
    });
    try {
      return await delegate.beginGrab();
    } finally {
      unsubscribe();
    }
  },
  MOVE_RELEASE: (pose: DisplayPose) => {
    delegate.updateGrab(pose);
    const moved = delegate.presentationPose();
    const result = delegate.endGrab(pose);
    return {
      moved,
      presented: delegate.presentationPose(),
      accepted: delegate.snapshot(),
      immediate: result === undefined,
    };
  },
  UPDATE: (pose: DisplayPose) => {
    delegate.updateGrab(pose);
    return true;
  },
  END: (pose: DisplayPose) => {
    delegate.endGrab(pose);
    return true;
  },
  /** A holder that takes the grab and then goes silent (never renews), like a crashed peer. */
  SILENT_GRAB: async (owner: ActorId) => {
    await PostMan.PostMessage({
      target: owner,
      type: "SUBSCRIBE",
      payload: { subscription: crypto.randomUUID() },
    }, true);
    return await PostMan.PostMessage({ target: owner, type: "BEGIN_GRAB", payload: null }, true);
  },
  DISPLAY_STATE: () => true,
  NAME: (name: string) => {
    setLocalParticipantName(name);
    return true;
  },
  POINT: (payload: { at: [number, number, number] | null; from?: [number, number, number] }) => {
    delegate.pointer(payload.at, payload.from ?? null);
    return true;
  },
  POINTERS: () => delegate.pointers(),
  GET: () => ({ accepted: delegate.snapshot(), presented: delegate.presentationPose() }),
  DISPOSE: async () => {
    await delegate.dispose();
    return true;
  },
});
