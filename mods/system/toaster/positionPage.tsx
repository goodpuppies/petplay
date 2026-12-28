/** Settings, Toaster, Position: where the HUD messages are in the view, shown by a sample there. */
import React from "react";
import {
  Buttons,
  Choice,
  SettingCell,
  SettingsPage,
  Slider,
} from "@petplay/classes/environment/ui/settingsControls.tsx";
import {
  type Corner,
  DEFAULT_CONFIG,
  HEIGHT_RANGE,
  heightField,
  type ToasterConfig,
  SIDE_RANGE,
  SIZE_RANGE,
} from "./config.ts";
import { send, useToasterStatus } from "./pageState.ts";

const CORNER_OPTIONS: { value: Corner; label: string }[] = [
  { value: "bottom-left", label: "Low L" },
  { value: "bottom-right", label: "Low R" },
  { value: "top-left", label: "Top L" },
  { value: "top-right", label: "Top R" },
];

const degrees = (value: number) => `${Math.round(value)}°`;

export default function MessagePositionPage(
  { showGuides, active }: { showGuides: boolean; active: boolean },
) {
  const [{ config }, updateConfig] = useToasterStatus(active);
  const height = heightField(config.corner);
  const update = (patch: Partial<ToasterConfig>) => {
    updateConfig(patch);
    // The same notice each time: it stays up and moves along with the slider.
    void send("SHOW", { id: "position-sample", text: "Messages show up here", icon: "📍" });
  };
  return (
    <SettingsPage showGuides={showGuides}>
      <SettingCell row={0} title="Corner" hint="Where they stack up" controlCols={6}>
        <Choice
          value={config.corner}
          options={CORNER_OPTIONS}
          onChange={(corner) => update({ corner })}
        />
      </SettingCell>
      <SettingCell
        row={1}
        title="Height"
        hint={height === "up" ? "Up from the middle" : "Down from the middle"}
        controlCols={6}
      >
        <Slider
          value={config[height]}
          min={HEIGHT_RANGE[0]}
          max={HEIGHT_RANGE[1]}
          step={1}
          format={degrees}
          onChange={(value) => update({ [height]: value })}
        />
      </SettingCell>
      <SettingCell row={2} title="Sideways" hint="Out from the middle" controlCols={6}>
        <Slider
          value={config.side}
          min={SIDE_RANGE[0]}
          max={SIDE_RANGE[1]}
          step={1}
          format={degrees}
          onChange={(side) => update({ side })}
        />
      </SettingCell>
      <SettingCell row={3} title="Size" hint="Also in the world" controlCols={6}>
        <Slider
          value={config.size}
          min={SIZE_RANGE[0]}
          max={SIZE_RANGE[1]}
          step={0.1}
          format={(value) => `${Math.round(value * 100)}%`}
          onChange={(size) => update({ size })}
        />
      </SettingCell>
      <SettingCell row={4} title="Try It" hint="Reset keeps the corner" controlCols={6}>
        <Buttons
          buttons={[
            { label: "SHOW", onClick: () => update({}) },
            {
              label: "RESET",
              onClick: () => {
                const { up, down, side, size } = DEFAULT_CONFIG;
                update({ up, down, side, size });
              },
            },
          ]}
        />
      </SettingCell>
    </SettingsPage>
  );
}
