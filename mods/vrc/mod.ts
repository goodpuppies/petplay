/** The VRChat mod: its Camera and OSC pages in the settings window. */
import type { Mod } from "@petplay/classes/mods/mod.ts";
import { featureEnabled } from "@petplay/classes/featureFlags.ts";

export default async function start(mod: Mod) {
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
