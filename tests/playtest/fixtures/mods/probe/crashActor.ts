/**
 * An actor that throws an uncaught error on `CRASH`. Once an actor's PostMan exists, stageforge
 * logs such errors and the actor keeps running; before that (a module that fails to load), the
 * host contains it (`classes/mods/workerErrors.ts`, the crasher fixture).
 */
import { actorState, PostMan } from "@petplay/submodules/stageforge/mod.ts";

const state = actorState({ name: "mod_probe_crash" });

new PostMan(
  state,
  {
    __INIT__: () => {},
    PING: () => "pong",
    CRASH: () => {
      setTimeout(() => {
        throw new Error("probe: this actor fails on purpose");
      });
      return true;
    },
  } as const,
);
