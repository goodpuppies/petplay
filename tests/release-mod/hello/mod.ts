/**
 * A user mod for `utils/compiled-smoke.ts`: copied into the user mods folder of a compiled
 * PetPlay, outside the binary. It imports PetPlay only through `@petplay/`, as a mod written
 * against a release would, and uses each part of the mod handle.
 */
import type { Mod } from "@petplay/classes/mods/mod.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";

export default async function start(mod: Mod) {
  await mod.loadInto("webxr", new URL("./inWebxr.ts", import.meta.url));
  await mod.loadInto("webxr", new URL("./hookToasts.ts", import.meta.url));
  await PostMan.create(new URL("./helloActor.ts", import.meta.url));
  await mod.shell.addSettingsPage({
    id: "hello",
    label: "Hello",
    subtitle: "A user mod's page",
    icon: "tune",
    page: new URL("./helloPage.tsx", import.meta.url),
  });
}
