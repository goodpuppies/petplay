import React, { useEffect, useState } from "react";
import {
  SettingCell,
  SettingsPage,
  Slider,
  ToggleSetting,
} from "@petplay/classes/environment/ui/settingsControls.tsx";
import { getAgentReplBaseUrl } from "@petplay/classes/utils.ts";
import type { AmbientStatus } from "./actor.ts";
import { type AmbientConfig, DEFAULT_CONFIG, LOWEST_BRIGHTNESS } from "./ambient.ts";

async function send(type: string, payload: unknown = null): Promise<AmbientStatus | null> {
  try {
    const res = await fetch(`${getAgentReplBaseUrl()}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "ambient_brightness", type, payload, reply: true }),
    });
    const body = await res.json();
    return body?.ok ? body.result as AmbientStatus : null;
  } catch {
    return null;
  }
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

/** Whether the page would draw both the same: no redraw for noise below a percent. */
function looksSame(a: AmbientStatus, b: AmbientStatus): boolean {
  const shown = (s: AmbientStatus) =>
    JSON.stringify([s.config, s.problem, s.level && percent(s.level), percent(Math.max(...s.tint))]);
  return shown(a) === shown(b);
}

export default function AmbientBrightnessPage(
  { showGuides, active }: { showGuides: boolean; active: boolean },
) {
  const [status, setStatus] = useState<AmbientStatus>({
    config: DEFAULT_CONFIG,
    level: null,
    tint: [1, 1, 1],
    problem: null,
  });

  useEffect(() => {
    if (!active) return;
    let alive = true;
    const poll = async () => {
      const next = await send("GETSTATE");
      if (alive && next) setStatus((prev) => looksSame(prev, next) ? prev : next);
    };
    void poll();
    const id = setInterval(() => void poll(), 1000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [active]);

  const { config, level, tint, problem } = status;
  const update = (patch: Partial<AmbientConfig>) => {
    setStatus((prev) => ({ ...prev, config: { ...prev.config, ...patch } }));
    void send("UPDATECONFIG", patch).then((next) => next && setStatus(next));
  };

  return (
    <SettingsPage showGuides={showGuides}>
      <ToggleSetting
        row={0}
        title="Follow the game"
        hint={problem ??
          (level === null
            ? "Dims PetPlay in dark worlds"
            : `Game ${percent(level)}, PetPlay ${percent(Math.max(...tint))}`)}
        value={config.automatic}
        onChange={(automatic) => update({ automatic })}
      />
      <SettingCell
        row={1}
        title="Bias"
        hint="Darker or brighter against the game"
        disabled={!config.automatic}
      >
        <Slider
          value={config.bias ?? 0}
          min={-0.5}
          max={0.5}
          step={0.05}
          format={(value) => `${value > 0 ? "+" : ""}${percent(value)}`}
          onChange={(bias) => update({ bias })}
        />
      </SettingCell>
      <SettingCell
        row={2}
        title="Brightness"
        hint={config.automatic ? "In a bright world" : "Of everything PetPlay shows"}
      >
        <Slider
          value={config.brightness}
          min={LOWEST_BRIGHTNESS}
          max={1}
          step={0.05}
          format={percent}
          onChange={(brightness) => update({ brightness })}
        />
      </SettingCell>
      <SettingCell row={3} title="Darkest" hint="In a black world" disabled={!config.automatic}>
        <Slider
          value={config.minimum}
          min={LOWEST_BRIGHTNESS}
          max={1}
          step={0.05}
          format={percent}
          onChange={(minimum) => update({ minimum })}
        />
      </SettingCell>
      <ToggleSetting
        row={4}
        title="Match colour"
        hint="Tints PetPlay towards the game's colour"
        value={config.matchColor}
        disabled={!config.automatic}
        onChange={(matchColor) => update({ matchColor })}
      />
      <SettingCell
        row={5}
        title="Colour amount"
        hint="How strong that tint is"
        disabled={!config.automatic || !config.matchColor}
      >
        <Slider
          value={config.colorAmount}
          min={0}
          max={1}
          step={0.05}
          format={percent}
          onChange={(colorAmount) => update({ colorAmount })}
        />
      </SettingCell>
    </SettingsPage>
  );
}
