import type { Mod } from "@petplay/classes/mods/mod.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";

export default async function start(mod: Mod) {
  await PostMan.create(new URL("./actor.ts", import.meta.url));
  await mod.loadInto("webxr", new URL("./inWebxr.ts", import.meta.url));
  await mod.shell.addWristButton({
    id: mod.id,
    icon: "border_outer",
    tooltip: "Take a picture",
    target: "hands_frame",
    type: "TOGGLE",
  });
  await mod.shell.addSettingsPage({
    id: mod.id,
    label: "Hands Frame",
    icon: "border_outer",
    page: new URL("./page.tsx", import.meta.url),
  });
}
