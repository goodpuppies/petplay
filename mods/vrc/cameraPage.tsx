/** Settings → Camera: VRChat's stream camera (moved out of `settingsWindow.tsx`). */
import React from "react";
import {
  Buttons,
  Choice,
  SettingCell,
  SettingsPage,
  ToggleSetting,
} from "@petplay/classes/environment/ui/settingsControls.tsx";
import { setSetting, useSetting, VRC_CAMERA_RESOLUTIONS } from "@petplay/classes/settings.ts";
import {
  useVrcCameraControls,
  useVrcCameraSnapshot,
} from "@petplay/classes/environment/vrcCameraStore.ts";

export default function CameraPage({ showGuides }: { showGuides: boolean }) {
  const snapshot = useVrcCameraSnapshot();
  const controls = useVrcCameraControls();
  const resolution = useSetting("vrcCameraResolution");
  const calibrating = snapshot?.tracker.live ?? false;
  const layerOn = snapshot?.layer.running ?? false;
  const unavailable = controls == null;

  return (
    <SettingsPage showGuides={showGuides}>
      <SettingCell row={0} title="Stream Resolution" hint="Match VRChat's stream camera">
        <Choice
          value={resolution}
          onChange={(next) => setSetting("vrcCameraResolution", next)}
          options={VRC_CAMERA_RESOLUTIONS.map((r) => ({ value: r, label: `${r.split("x")[1]}P` }))}
        />
      </SettingCell>
      <SettingCell
        row={1}
        title="Calibration"
        hint={unavailable
          ? "The camera is not running"
          : calibrating
          ? "Sampling: hold the camera steady"
          : "Hold the camera while it calibrates"}
        controlCols={2}
        disabled={unavailable}
      >
        <Buttons
          buttons={[{
            label: calibrating ? "STOP" : "CALIBRATE",
            tone: calibrating ? "accent" : "plain",
            disabled: unavailable,
            onClick: () => controls?.setLive(!calibrating),
          }]}
        />
      </SettingCell>
      <ToggleSetting
        row={2}
        title="Recording Layer"
        hint="An OBS capture layer above VRChat"
        value={layerOn}
        disabled={unavailable}
        onChange={(next) => void controls?.setLayer(next).catch(() => {})}
      />
    </SettingsPage>
  );
}
