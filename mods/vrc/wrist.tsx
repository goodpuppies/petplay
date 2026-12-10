/** The VRChat mod's wrist entry: the CAMERA page, and the camera layer's status on the face. */
import { useMemo } from "react";
import { featureEnabled } from "@petplay/classes/featureFlags.ts";
import {
  type WristPageContribution,
  wristPages,
  wristStatus,
} from "@petplay/classes/mods/contributions.ts";
import { useVrcCameraSnapshot } from "@petplay/classes/environment/vrcCameraStore.ts";
import { CameraSettingsView } from "./cameraView.tsx";

const CAMERA_PAGE: WristPageContribution = {
  id: "camera",
  label: "CAMERA",
  after: "layouts",
  Page: CameraSettingsView,
};

export default function VrchatWrist() {
  wristPages.useContribution(featureEnabled("camera") ? CAMERA_PAGE : null);
  const camera = useVrcCameraSnapshot();
  const text = camera?.layer.running
    ? `Camera layer on · ${
      camera.tracker.calibration || camera.tracker.liveFit ? "synced" : "not synced"
    }`
    : null;
  const status = useMemo(() => text == null ? null : { id: "vrc-camera", text }, [text]);
  wristStatus.useContribution(status);
  return null;
}
