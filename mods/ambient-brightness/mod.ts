/**
 * Keeps PetPlay about as bright as the game behind it: `actor.ts` measures the game's desktop
 * window (`classes/watchWindow.ts`), decides a tint (`ambient.ts`) and sends it to every actor that owns
 * overlays (`classes/overlayTint.ts`).
 */
import type { Mod } from "@petplay/classes/mods/mod.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";

export default async function start(mod: Mod) {
  await PostMan.create(new URL("./actor.ts", import.meta.url));
  await mod.shell.addSettingsPage({
    id: "ambient-brightness",
    label: "Brightness",
    icon: "tune",
    page: new URL("./page.tsx", import.meta.url),
  });
}
