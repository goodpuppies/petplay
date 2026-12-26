/** Stands in for another person's `displayShare`: one shared screen, with sound. */
import { actorState, PostMan } from "../../../submodules/stageforge/mod.ts";

const state = actorState({ name: "sharingPeer" });

new PostMan(
  state,
  {
    __INIT__: () => {},
    GUARDED: ({ type }: { type: string }) =>
      type === "DESCRIBE"
        ? {
          name: "alice-pc",
          input: null,
          audio: true,
          screens: [{
            index: 0,
            name: "DISPLAY1",
            width: 1920,
            height: 1080,
            primary: true,
            region: { x: 0, y: 0, width: 1920, height: 1080 },
            input: false,
          }],
        }
        : null,
  } as const,
);
