/**
 * The VRChat mod: the OSC link to VRChat (`oscLink.ts`, which also runs the world origin), who is
 * in the user's instance (`vrchatPresence.ts`), and its Camera and OSC pages in the settings
 * window. Turning it off stops the link; the core finds it by name (`vrchatLink`) and
 * does without it.
 */
import type { Mod } from "@petplay/classes/mods/mod.ts";
import { featureEnabled } from "@petplay/classes/featureFlags.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";

export default async function start(mod: Mod) {
  await PostMan.create(new URL("./oscLink.ts", import.meta.url));
  // Who is in the same instance, for the core's peer discovery (`vrcPeers`).
  await PostMan.create(new URL("./vrchatPresence.ts", import.meta.url));
  const camera = featureEnabled("camera");
  if (camera) {
    await mod.shell.addSettingsPage({
      id: "camera",
      label: "Camera",
      subtitle: "VRC camera stream, calibration, and layer",
      icon: "videogame_asset",
      after: "text",
      page: new URL("./cameraPage.tsx", import.meta.url),
    });
  }
  await mod.shell.addSettingsPage({
    id: "osc",
    label: "OSC",
    subtitle: "VRChat OSCQuery, world origin, and avatar parameters",
    icon: "wifi",
    // Without the camera flag, OSC takes Camera's place after Text.
    after: camera ? "camera" : "text",
    page: new URL("./oscPage.tsx", import.meta.url),
  });
}
