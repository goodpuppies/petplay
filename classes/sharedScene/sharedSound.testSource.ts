/** Stand-in desktopSource for `sharedSound.test.ts`: counts the sound's starts and stops. */
import { actorState, PostMan } from "../../submodules/stageforge/mod.ts";

const state = actorState({ name: "soundSource", starts: 0, stops: 0 });
new PostMan(state, {
  __HEALTH__: () => ({ starts: state.starts, stops: state.stops }),
  DESCRIBE: () => ({
    machine: "AlicePC",
    audio: true,
    screens: [{
      index: 0,
      name: "DP-1",
      primary: true,
      width: 1920,
      height: 1080,
      region: { x: 0, y: 0, width: 1, height: 1 },
    }],
  }),
  LISTWINDOWS: () => [],
  STOP: () => true,
  AUDIO: () => {
    state.starts++;
    return { host: "127.0.0.1", port: 1, fingerprint: "f", code: "sound-code" };
  },
  STOPAUDIO: () => {
    state.stops++;
    return true;
  },
});
