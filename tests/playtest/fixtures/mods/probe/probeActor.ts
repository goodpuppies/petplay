/** An actor the probe mod owns; it should stop when the mod is unloaded. */
import { actorState, PostMan } from "@petplay/submodules/stageforge/mod.ts";

const state = actorState({ name: "mod_probe" });

new PostMan(
  state,
  {
    __INIT__: () => {},
    PING: () => "pong",
  } as const,
);
