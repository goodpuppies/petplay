/** The tile on the wrist menu that puts the plush in front of you and shares it, or takes it away. */
import { fileURLToPath } from "node:url";
import type { Mod } from "@petplay/classes/mods/mod.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";

export default async function start(mod: Mod) {
  const sceneActors = await PostMan.find("sceneActors");
  if (!sceneActors) throw new Error("this PetPlay cannot run apps");
  const app = { dir: fileURLToPath(mod.dir), button: "fumo" };
  await mod.shell.addWristButton({
    id: app.button,
    icon: "add",
    tooltip: "Fumo",
    target: sceneActors,
    type: "TOGGLE",
    payload: { ...app, on: null },
  });
  return () => {
    PostMan.PostMessage({ target: sceneActors, type: "TOGGLE", payload: { ...app, on: false } });
  };
}
