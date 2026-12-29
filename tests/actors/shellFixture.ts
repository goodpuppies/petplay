/** Stands in for `main` and `webxr` in `modRestart.test.ts`: mods register into it. */
import { actorState, PostMan } from "../../submodules/stageforge/mod.ts";

const registry: Record<string, string> = {};
new PostMan(actorState({ name: "shellFixture" }), {
  REGISTER: (actors: Record<string, string>) => Object.assign(registry, actors),
  GETACTORREGISTRY: () => registry,
  SETMODMANAGER: () => true,
  MODSTATES: () => true,
  MODADDWRISTBUTTON: () => true,
  MODSETWRISTBUTTONACTIVE: () => true,
});
