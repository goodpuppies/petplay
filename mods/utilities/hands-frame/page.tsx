/** Settings, Hands Frame. */
import React, { useEffect, useState } from "react";
import {
  SettingCell,
  SettingsPage,
  Slider,
  ToggleSetting,
} from "@petplay/classes/environment/ui/settingsControls.tsx";
import { getAgentReplBaseUrl } from "@petplay/classes/utils.ts";
import {
  DEFAULT_CONFIG,
  FOCUS_OFFSET,
  GRAB_THRESHOLD,
  type HandsFrameConfig,
  ZOOM,
} from "./config.ts";

async function send(type: string, payload: unknown = null): Promise<HandsFrameConfig | null> {
  try {
    const res = await fetch(`${getAgentReplBaseUrl()}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "hands_frame", type, payload, reply: true }),
    });
    const body = await res.json();
    return body?.ok ? body.result as HandsFrameConfig : null;
  } catch {
    return null;
  }
}

export default function HandsFramePage(
  { showGuides, active }: { showGuides: boolean; active: boolean },
) {
  const [config, setConfig] = useState(DEFAULT_CONFIG);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    void send("GETCONFIG").then((next) => alive && next && setConfig(next));
    return () => {
      alive = false;
    };
  }, [active]);
  const update = (patch: Partial<HandsFrameConfig>) => {
    setConfig({ ...config, ...patch });
    void send("UPDATECONFIG", patch).then((next) => next && setConfig(next));
  };
  return (
    <SettingsPage showGuides={showGuides}>
      <ToggleSetting
        row={0}
        col={0}
        span={1}
        title="Copy automatically"
        hint="To the clipboard"
        value={config.copyAutomatically}
        onChange={(copyAutomatically) => update({ copyAutomatically })}
      />
      <ToggleSetting
        row={0}
        col={1}
        span={1}
        title="Save automatically"
        hint="VRChat saves its own"
        value={config.saveAutomatically}
        onChange={(saveAutomatically) => update({ saveAutomatically })}
      />
      <ToggleSetting
        row={1}
        title="Take several pictures"
        hint="The frame stays until you let go, then shows them all"
        value={config.severalPictures}
        onChange={(severalPictures) => update({ severalPictures })}
      />
      <ToggleSetting
        row={2}
        title="Snap to level"
        hint="When you turn the frame with the left trigger"
        value={config.snapToLevel}
        onChange={(snapToLevel) => update({ snapToLevel })}
      />
      <SettingCell
        row={3}
        title="Zoom"
        hint="Above 100%: tighter than the frame"
        controlCols={6}
      >
        <Slider
          value={config.zoom}
          min={ZOOM.least}
          max={ZOOM.most}
          step={0.05}
          format={(value) => `${Math.round(value * 100)}%`}
          onChange={(zoom) => update({ zoom })}
        />
      </SettingCell>
      <SettingCell
        row={4}
        title="Focus offset"
        hint="Focuses this far behind the dot"
        controlCols={6}
      >
        <Slider
          value={config.focusOffset}
          min={FOCUS_OFFSET.least}
          max={FOCUS_OFFSET.most}
          step={0.01}
          format={(value) => `${Math.round(value * 100)} cm`}
          onChange={(focusOffset) => update({ focusOffset })}
        />
      </SettingCell>
      <SettingCell
        row={5}
        title="Grab Threshold"
        hint="How hard to squeeze to hold the frame"
        controlCols={6}
      >
        <Slider
          value={config.grabThreshold}
          min={GRAB_THRESHOLD.least}
          max={GRAB_THRESHOLD.most}
          step={0.05}
          format={(value) => `${Math.round(value * 100)}%`}
          onChange={(grabThreshold) => update({ grabThreshold })}
        />
      </SettingCell>
    </SettingsPage>
  );
}
