import { type ActorId, actorState, PostMan } from "../../submodules/stageforge/mod.ts";
import {
  connectDisplayDelegate,
  createOwnedDisplayDelegate,
  type DisplayDelegate,
  type DisplayPose,
} from "../../classes/sharedScene/displayDelegate.ts";
import { Display } from "../../classes/sharedScene/display.ts";
let delegate: DisplayDelegate;
let wrapper: Display;
const pose: DisplayPose = { position: [0, 1, 0], orientation: [0, 0, 0, 1], scale: [1, 1, 1] };
new PostMan(actorState({ name: "displayTestHost" }), {
  OWN: async (remote: boolean) => {
    delegate = createOwnedDisplayDelegate("screen", pose, remote ? { canGrab: () => true } : {});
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
  GET: () => ({ accepted: delegate.snapshot(), presented: delegate.presentationPose() }),
  DISPOSE: async () => {
    await delegate.dispose();
    return true;
  },
});
