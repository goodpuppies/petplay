/** Settings → Camera: VRChat's stream camera (moved out of `settingsWindow.tsx`). */
import React, { useState } from "react";
import { Text } from "@petplay/classes/environment/ui/text.tsx";
import { Grid } from "@petplay/classes/environment/ui/grid.tsx";
import { COLOR, GAP } from "@petplay/classes/environment/ui/tokens.ts";
import {
  ActionButton,
  SegmentedControl,
  SettingRow,
  ToggleControl,
} from "@petplay/classes/environment/ui/settingsWindow.tsx";
import { setSetting, useSetting, VRC_CAMERA_RESOLUTIONS } from "@petplay/classes/settings.ts";
import {
  useVrcCameraControls,
  useVrcCameraSnapshot,
} from "@petplay/classes/environment/vrcCameraStore.ts";

export default function CameraPage({ showGuides }: { showGuides: boolean }) {
  const snapshot = useVrcCameraSnapshot();
  const controls = useVrcCameraControls();
  const resolution = useSetting("vrcCameraResolution");
  const [mockCalibrating, setMockCalibrating] = useState(false);
  const [mockLayerOn, setMockLayerOn] = useState(false);
  const calibrating = snapshot ? snapshot.tracker.live : mockCalibrating;
  const layerOn = snapshot ? snapshot.layer.running : mockLayerOn;

  return (
    <Grid cols={1} rows={4} gap={GAP} padding={0} showGuides={showGuides}>
      <SettingRow row={0} title="VRC Camera Resolution" description="Match VRChat stream size">
        <SegmentedControl
          value={resolution}
          onChange={(next) => setSetting("vrcCameraResolution", next)}
          options={VRC_CAMERA_RESOLUTIONS.map((r) => ({
            value: r,
            label: r.split("x")[1] + "p",
          }))}
          itemWidth={82}
        />
      </SettingRow>
      <SettingRow
        row={1}
        title="Camera Calibration"
        description="Hold the camera while calibrating"
      >
        <ActionButton
          label={calibrating ? "STOP CALIBRATE" : "CALIBRATE"}
          tone={calibrating ? "accent" : "outline"}
          onClick={() => {
            if (controls) controls.setLive(!calibrating);
            else setMockCalibrating((v) => !v);
          }}
        />
      </SettingRow>
      <SettingRow row={2} title="Recording Layer" description="OBS capture layer above VRChat">
        <ToggleControl
          value={layerOn}
          onChange={(next) => {
            if (controls) void controls.setLayer(next).catch(() => {});
            else setMockLayerOn(next);
          }}
        />
      </SettingRow>
      <SettingRow row={3} title="OSC Tracker" description="VRChat camera → Stream with OSC enabled">
        <Text color={COLOR.inkDim} fontSize={16}>
          {calibrating ? "Sampling…" : layerOn ? "Layer active" : "Idle"}
        </Text>
      </SettingRow>
    </Grid>
  );
}
