/**
 * The VRChat mod: the OSC link to VRChat (`oscLink.ts`, which also runs the world origin), who is
 * in the user's instance (`vrchatPresence.ts`), the instance menu that shows them (`instanceMenu.tsx`,
 * from a button on the wrist), and its Camera and OSC pages in the settings window. Turning it off
 * stops the link; the core finds it by name (`vrchatLink`) and does without it.
 */
import type { Mod } from "@petplay/classes/mods/mod.ts";
import { featureEnabled } from "@petplay/classes/featureFlags.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";
import type { ModMessage } from "@petplay/classes/mods/modMessages.ts";

export default async function start(mod: Mod) {
  await PostMan.create(new URL("./oscLink.ts", import.meta.url));
  // Who is in the same instance, for the core's peer discovery (`peers`).
  await PostMan.create(new URL("./vrchatPresence.ts", import.meta.url));
  await mod.loadInto("webxr", new URL("./inWebxr.ts", import.meta.url));
  await mod.shell.addWristButton({
    id: "vrc-instance-menu",
    icon: "group",
    tooltip: "Instance",
    target: "webxr",
    type: "MODMESSAGE",
    payload: { channel: "vrc-instance-menu", data: null } satisfies ModMessage,
  });
  const camera = featureEnabled("camera");
  if (camera) {
    await mod.shell.addSettingsPage({
      id: "camera",
      label: "Camera",
      icon: "videogame_asset",
      page: new URL("./cameraPage.tsx", import.meta.url),
    });
  }
  await mod.shell.addSettingsPage({
    id: "osc",
    label: "OSC",
    icon: "wifi",
    after: "camera",
    page: new URL("./oscPage.tsx", import.meta.url),
  });
}
