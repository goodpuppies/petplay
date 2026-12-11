/** Playtest fixture (`tests/playtest/mods.ts`): one of each thing a mod can do. */
import type { Mod } from "@petplay/classes/mods/mod.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";

export default async function start(mod: Mod) {
  await mod.loadInto("webxr", new URL("./inWebxr.ts", import.meta.url));
  await mod.loadInto("webxr", new URL("./hookToasts.ts", import.meta.url));
  await PostMan.create(new URL("./probeActor.ts", import.meta.url));
  await PostMan.create(new URL("./crashActor.ts", import.meta.url));
  await mod.shell.addSettingsPage({
    id: "probe",
    label: "Probe",
    subtitle: "A mod's page",
    icon: "tune",
    page: new URL("./probePage.tsx", import.meta.url),
  });
}
