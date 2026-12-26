/** One person's end of the plush's `play.ts`, for `play.test.ts`. */
import { type ActorId, actorState, PostMan } from "../../submodules/stageforge/mod.ts";
import {
  connectDisplayDelegate,
  createOwnedDisplayDelegate,
  type DisplayPose,
} from "../../classes/sharedScene/displayDelegate.ts";
import { SharedPlay, type Touch } from "../../actors/fumo/play.ts";

let play: SharedPlay;
const touches: Touch[] = [];
const at = (x: number, y: number): DisplayPose => ({
  position: [x, y, 0],
  orientation: [0, 0, 0, 1],
  scale: [1, 1, 1],
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

new PostMan(actorState({ name: "playHost" }), {
  JOIN: async (owner: ActorId | null) => {
    const delegate = owner
      ? await connectDisplayDelegate(owner)
      : createOwnedDisplayDelegate("plush", at(0, 1), { canGrab: () => true });
    await delegate.ready;
    play = new SharedPlay(delegate, {
      halfHeight: 0.2,
      floor: () => 0,
      onTouch: (touch) => touches.push(touch),
    });
    return play.actorId;
  },
  TOUCH: () => {
    play.touch([0, 0.1, 0]);
    return true;
  },
  /** Moves it at `speed` for 100 ms and lets go. */
  THROW: async (speed: number) => {
    if (!(await play.beginGrab()).ok) return false;
    const started = performance.now();
    let pose = at(0, 1.5);
    while (performance.now() - started < 100) {
      const t = (performance.now() - started) / 1000;
      pose = at(speed * t, 1.5 + speed * t);
      play.updateGrab(pose);
      await sleep(10);
    }
    play.endGrab(pose);
    return true;
  },
  GRAB: async () => (await play.beginGrab()).ok,
  GET: () => {
    const { pose, grab } = play.snapshot();
    return { pose, holder: grab?.holder ?? null, touches, inHand: play.inMyHand() };
  },
  __SHUTDOWN__: () => play?.dispose(),
});
