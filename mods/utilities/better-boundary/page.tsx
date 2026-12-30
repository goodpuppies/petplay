import React, { useEffect, useState } from "react";
import {
  Buttons,
  Choice,
  SettingCell,
  SettingsPage,
  ToggleSetting,
} from "@petplay/classes/environment/ui/settingsControls.tsx";
import { getAgentReplBaseUrl } from "@petplay/classes/utils.ts";
import { type BoundaryState, DEFAULT_CONFIG, type FloorEffect } from "./types.ts";

async function sendBoundary<T = BoundaryState>(
  type: string,
  payload: unknown = null,
): Promise<T | null> {
  try {
    const res = await fetch(`${getAgentReplBaseUrl()}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "better_boundary", type, payload, reply: true }),
    });
    const body = await res.json();
    return body?.ok ? (body.result as T) : null;
  } catch {
    return null;
  }
}

export default function BetterBoundarySettingsPage(
  { showGuides, active }: { showGuides: boolean; active: boolean },
) {
  const [state, setState] = useState<BoundaryState>({
    config: DEFAULT_CONFIG,
    profiles: [],
    panelOpen: false,
    editMode: false,
  });

  useEffect(() => {
    if (!active) return;
    let alive = true;
    const poll = async () => {
      const next = await sendBoundary<BoundaryState>("GETSTATE");
      if (alive && next) setState(next);
    };
    void poll();
    const id = setInterval(() => void poll(), 400);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [active]);

  const update = (patch: Partial<BoundaryState["config"]>) => {
    setState((prev) => ({ ...prev, config: { ...prev.config, ...patch } }));
    void sendBoundary<BoundaryState>("UPDATECONFIG", patch).then((next) => {
      if (next) setState(next);
    });
  };

  return (
    <SettingsPage showGuides={showGuides}>
      <ToggleSetting
        row={0}
        title="Better Boundary"
        hint="Space-move safe custom VR boundary"
        value={state.config.enabled}
        onChange={(enabled) => update({ enabled })}
      />
      <ToggleSetting
        row={1}
        title="Show on Wireless Headsets"
        hint="Off by default: Quest and similar have their own boundary"
        value={state.config.showOnWireless}
        onChange={(showOnWireless) => update({ showOnWireless })}
      />
      <SettingCell
        row={2}
        title="Boundary Menu"
        hint="Open the floating Better Boundary menu in VR"
        controlCols={2}
      >
        <Buttons
          buttons={[
            {
              label: state.panelOpen ? "CLOSE MENU" : "OPEN MENU",
              onClick: () => {
                void sendBoundary<BoundaryState>("SETPANELOPEN", !state.panelOpen).then((next) => {
                  if (next) setState(next);
                });
              },
            },
            {
              label: state.editMode ? "EXIT EDIT MODE" : "EDIT PLAYSPACE",
              onClick: () => {
                void sendBoundary<BoundaryState>("SETEDITMODE", !state.editMode).then((next) => {
                  if (next) setState(next);
                });
              },
            },
          ]}
        />
      </SettingCell>
      <SettingCell
        row={3}
        title="Floor Effect"
        hint="Peripheral filters the line out of center vision until close"
        controlCols={2}
      >
        <Choice<FloorEffect>
          value={state.config.floorEffect}
          options={[
            { value: "peripheral", label: "Peripheral" },
            { value: "solid", label: "Solid" },
            { value: "proximity", label: "Proximity" },
            { value: "pulse", label: "Pulse" },
          ]}
          onChange={(floorEffect) => update({ floorEffect })}
        />
      </SettingCell>
      <ToggleSetting
        row={4}
        title="Altitude Hide"
        hint={`Hide when head is ${state.config.altitudeMode} ${state.config.altitudeThreshold.toFixed(2)}m`}
        value={state.config.altitudeHideEnabled}
        onChange={(altitudeHideEnabled) => update({ altitudeHideEnabled })}
      />
      <ToggleSetting
        row={5}
        title="Proximity Walls"
        hint="Show walls when head or hands approach the edge"
        value={state.config.wallEnabled}
        onChange={(wallEnabled) => update({ wallEnabled })}
      />
    </SettingsPage>
  );
}
