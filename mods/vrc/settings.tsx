/** The VRChat mod's settings-window entry: the Camera and OSC categories. */
import { featureEnabled } from "@petplay/classes/featureFlags.ts";
import {
  settingsCategories,
  type SettingsCategoryContribution,
} from "@petplay/classes/mods/contributions.ts";
import { CameraPage } from "./cameraPage.tsx";
import { OscPage } from "./oscPage.tsx";

const CAMERA: SettingsCategoryContribution = {
  id: "camera",
  label: "Camera",
  subtitle: "VRC camera stream, calibration, and layer",
  icon: "videogame_asset",
  after: "text",
  Page: CameraPage,
};

const OSC: SettingsCategoryContribution = {
  id: "osc",
  label: "OSC",
  subtitle: "VRChat OSCQuery, world origin, and avatar parameters",
  icon: "wifi",
  after: "camera",
  Page: OscPage,
};

export default function VrchatSettings() {
  settingsCategories.useContribution(featureEnabled("camera") ? CAMERA : null);
  // Without the camera flag, OSC still follows Text, where Camera would be.
  settingsCategories.useContribution(featureEnabled("camera") ? OSC : OSC_AFTER_TEXT);
  return null;
}

const OSC_AFTER_TEXT: SettingsCategoryContribution = { ...OSC, after: "text" };
