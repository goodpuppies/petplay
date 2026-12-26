/**
 * PetPlay's toolkit for messages in space: PetPlay and other mods send them, this draws them. Now
 * Garry's Mod style notices on the HUD and text in the world; `markdown/toaster.md` has the rest.
 *
 * - `actor.ts` holds the settings and follows PetPlay's log, sending on what passes `config.ts`;
 * - `inWebxr.ts` receives those and everything sent with `classes/toaster.ts`, and mounts the
 *   notices (`hud.tsx`) and the text in the world (`spatial.tsx`).
 */
import type { Mod } from "@petplay/classes/mods/mod.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";

export default async function start(mod: Mod) {
  await PostMan.create(new URL("./actor.ts", import.meta.url));
  await mod.loadInto("webxr", new URL("./inWebxr.ts", import.meta.url));
  await mod.shell.addSettingsPage({
    id: "toaster",
    label: "Messages",
    icon: "notifications",
    page: new URL("./page.tsx", import.meta.url),
  });
  await mod.shell.addSettingsPage({
    id: "toaster-position",
    label: "Position",
    icon: "open_with",
    after: "toaster",
    page: new URL("./positionPage.tsx", import.meta.url),
  });
  await mod.shell.addSettingsPage({
    id: "toaster-log",
    label: "Log",
    icon: "tune",
    after: "toaster-position",
    page: new URL("./logPage.tsx", import.meta.url),
  });
}
