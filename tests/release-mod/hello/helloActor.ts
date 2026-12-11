/** An actor of the mod's own, in a worker started from a file outside the binary. */
import { actorState, PostMan } from "@petplay/submodules/stageforge/mod.ts";

const state = actorState({ name: "mod_hello" });

new PostMan(
  state,
  {
    __INIT__: () => {},
    HELLO: () => "hello from a user mod",
  } as const,
);
