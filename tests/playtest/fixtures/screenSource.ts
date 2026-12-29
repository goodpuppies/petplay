/** Stand-in householdDesktops for `stick-scroll.ts`: one made-up screen, with no picture. */
import { actorState, PostMan } from "../../../submodules/stageforge/mod.ts";

const SCREEN_ID = "remote:test-screen";
const state = actorState({ name: "householdDesktops" });

new PostMan(state, {
  __HEALTH__: () => ({}),
  GETPOSES: () => [],
  LIST: () => [{
    id: SCREEN_ID,
    name: "Test screen",
    priority: -1,
    logicalX: 0,
    logicalY: 0,
    logicalWidth: 1600,
    logicalHeight: 900,
    crop: { x: 0, y: 0, width: 1, height: 1 },
    overlayHostActor: state.id,
  }],
});
