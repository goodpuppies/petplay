/**
 * The example mod (docs/modding/README.md). Copy this folder into your user mods folder to try
 * it, or to start a mod of your own; the folder name is the mod's id.
 *
 * This module is the mod's `main` (`mod.json`). It runs in the mod's own actor, and its default
 * export is called once with the mod's handle. Everything it sets up is undone when the mod is
 * turned off, without code here having to track it.
 *
 * `utils/compiled-smoke.ts` installs this mod into a release build and checks each part.
 */
import type { Mod } from "@petplay/classes/mods/mod.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";

export default async function start(mod: Mod) {
  // Code that runs inside another actor's worker: here the scene (`webxr`).
  await mod.loadInto("webxr", new URL("./inWebxr.ts", import.meta.url));
  // A patch on one of PetPlay's functions, also from inside `webxr`.
  await mod.loadInto("webxr", new URL("./hookToasts.ts", import.meta.url));
  // An actor of the mod's own. It stops when the mod does.
  await PostMan.create(new URL("./exampleActor.ts", import.meta.url));
  // A page in the settings window's sidebar.
  await mod.shell.addSettingsPage({
    id: "example",
    label: "Example",
    subtitle: "A mod's page",
    icon: "tune",
    page: new URL("./examplePage.tsx", import.meta.url),
  });
  // A function returned here would run when the mod is turned off.
}
