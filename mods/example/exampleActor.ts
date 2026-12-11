/**
 * An actor the mod owns, made with `PostMan.create` from `mod.ts`. Other actors reach it by
 * name (`PostMan.find("mod_example")`); it stops when the mod is turned off.
 *
 * Every handler that a caller awaits must return a value: stageforge sends no reply for
 * `undefined`.
 */
import { actorState, PostMan } from "@petplay/submodules/stageforge/mod.ts";

const state = actorState({ name: "mod_example" });

new PostMan(
  state,
  {
    __INIT__: () => {},
    HELLO: () => "hello from the example mod",
  } as const,
);
