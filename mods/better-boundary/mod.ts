import type { Mod } from "@petplay/classes/mods/mod.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";

export default async function start(mod: Mod) {
  await PostMan.create(new URL("./actor.ts", import.meta.url));
  await mod.loadInto("webxr", new URL("./inWebxr.ts", import.meta.url));
  await mod.shell.addWristButton({
    id: "better-boundary",
    icon: "border_outer",
    tooltip: "Better Boundary",
    target: "better_boundary",
    type: "TOGGLEPANEL",
  });
  await mod.shell.addSettingsPage({
    id: "better-boundary",
    label: "Boundary",
    icon: "border_outer",
    page: new URL("./page.tsx", import.meta.url),
  });
}
