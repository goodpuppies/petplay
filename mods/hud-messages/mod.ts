/**
 * Garry's Mod style messages in the headset, for developers and for other mods.
 *
 * - `actor.ts` holds the settings and follows PetPlay's log, sending on what passes `config.ts`;
 * - `inWebxr.ts` receives those and everything sent with `classes/hudMessages.ts`, and mounts the
 *   notices (`hud.tsx`) and the text in the world (`spatial.tsx`).
 */
import type { Mod } from "@petplay/classes/mods/mod.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";

export default async function start(mod: Mod) {
  await PostMan.create(new URL("./actor.ts", import.meta.url));
  await mod.loadInto("webxr", new URL("./inWebxr.ts", import.meta.url));
  await mod.shell.addSettingsPage({
    id: "hud-messages",
    label: "Messages",
    icon: "notifications",
    page: new URL("./page.tsx", import.meta.url),
  });
  await mod.shell.addSettingsPage({
    id: "hud-messages-position",
    label: "Message Position",
    icon: "open_with",
    after: "hud-messages",
    page: new URL("./positionPage.tsx", import.meta.url),
  });
  await mod.shell.addSettingsPage({
    id: "hud-messages-log",
    label: "Message Log",
    icon: "tune",
    after: "hud-messages-position",
    page: new URL("./logPage.tsx", import.meta.url),
  });
}
