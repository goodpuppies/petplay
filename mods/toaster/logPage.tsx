/** Settings, Toaster, Log: which log channels are shown, and from which level. */
import React, { useState } from "react";
import {
  Buttons,
  Choice,
  Cycler,
  SettingCell,
  SettingsPage,
  ToggleSetting,
} from "@petplay/classes/environment/ui/settingsControls.tsx";
import { DEFAULT_CONFIG, type ShownLevel } from "./config.ts";
import { useToasterStatus } from "./pageState.ts";

const LEVEL_OPTIONS: { value: ShownLevel; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "error", label: "Error" },
  { value: "warning", label: "Warn" },
  { value: "notice", label: "Notice" },
  { value: "info", label: "Info" },
  { value: "debug", label: "Debug" },
];

export default function MessageLogPage(
  { showGuides, active }: { showGuides: boolean; active: boolean },
) {
  const [{ config, channels, followingLog }, update] = useToasterStatus(active);
  const [picked, setPicked] = useState<string | null>(null);
  const channel = picked != null && channels.includes(picked) ? picked : channels[0] ?? null;
  const own = channel == null ? undefined : config.channels[channel];
  const pick = (step: number) => {
    if (channel == null) return;
    setPicked(channels[(channels.indexOf(channel) + step + channels.length) % channels.length]!);
  };
  const setLevel = (level: ShownLevel | "default") => {
    if (channel == null) return;
    // Newly seen channels move the first one along; keep the one being changed.
    setPicked(channel);
    const { [channel]: _old, ...rest } = config.channels;
    update({ channels: level === "default" ? rest : { ...rest, [channel]: level } });
  };
  return (
    <SettingsPage showGuides={showGuides}>
      <SettingCell
        row={0}
        title="Show From"
        hint={followingLog ? "This level and worse" : "PetPlay's structured log is off"}
        hintTone={followingLog ? "dim" : "danger"}
        controlCols={7}
      >
        <Choice value={config.level} options={LEVEL_OPTIONS} onChange={(level) => update({ level })} />
      </SettingCell>
      <SettingCell row={1} title="Channel" hint="Seen in the log so far" controlCols={7}>
        <Cycler
          label={channel ?? "none yet"}
          disabled={channel == null}
          onPrevious={() => pick(-1)}
          onNext={() => pick(1)}
        />
      </SettingCell>
      <SettingCell
        row={2}
        title="This Channel"
        hint={own ? "And all under it" : "Same as above"}
        controlCols={7}
      >
        <Choice<ShownLevel>
          value={own ?? null}
          options={LEVEL_OPTIONS}
          disabled={channel == null}
          onChange={setLevel}
        />
      </SettingCell>
      <ToggleSetting
        row={3}
        title="Plain Errors"
        hint="Say which part failed, not the log line"
        value={config.plainProblems}
        onChange={(plainProblems) => update({ plainProblems })}
      />
      <SettingCell row={4} title="Reset" hint="This channel, or all of them" controlCols={5}>
        <Buttons
          buttons={[
            { label: "CHANNEL", disabled: own === undefined, onClick: () => setLevel("default") },
            { label: "ALL", onClick: () => update({ channels: DEFAULT_CONFIG.channels }) },
          ]}
        />
      </SettingCell>
    </SettingsPage>
  );
}
