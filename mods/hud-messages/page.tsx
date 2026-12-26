/** Settings, Messages: how messages look and sound, and samples of them. */
import React from "react";
import {
  Buttons,
  Choice,
  SettingCell,
  SettingsPage,
  Slider,
  ToggleSetting,
} from "@petplay/classes/environment/ui/settingsControls.tsx";
import type { EmojiStyle } from "@petplay/classes/emoji.ts";
import { setSetting, useSetting } from "@petplay/classes/settings.ts";
import type { HudMessage, SpatialMessage } from "@petplay/classes/hudMessageTypes.ts";
import { type Corner, SECONDS_RANGE, SIZE_RANGE } from "./config.ts";
import { send, useHudStatus } from "./pageState.ts";
import { gameSoundsFound } from "./sounds.ts";

const CORNER_OPTIONS: { value: Corner; label: string }[] = [
  { value: "bottom-left", label: "Low L" },
  { value: "bottom-right", label: "Low R" },
  { value: "top-left", label: "Top L" },
  { value: "top-right", label: "Top R" },
];

const EMOJI_OPTIONS: { value: EmojiStyle; label: string }[] = [
  { value: "noto", label: "Noto" },
  { value: "twemoji", label: "Twemoji" },
];
/** Twemoji's license asks for the credit. */
const EMOJI_HINTS: Record<EmojiStyle, string> = {
  noto: "Noto Color Emoji by Google",
  twemoji: "Twemoji by Twitter, CC BY 4.0",
};

const show = (message: HudMessage) => void send("SHOW", message);

/** A nameplate with a line of chat above it, in the middle of the playspace. */
function showSample(): void {
  const at = { group: "sample", position: [0, 1.7, 0], seconds: 10 } as const;
  const messages: SpatialMessage[] = [
    { ...at, id: "sample-name", style: "nameplate", text: "Sample", color: "#ffd24a" },
    { ...at, id: "sample-chat", style: "chat", text: "hi, I am standing here", sound: true },
  ];
  for (const message of messages) void send("SHOWSPATIAL", message);
}

export default function MessagesPage(
  { showGuides, active }: { showGuides: boolean; active: boolean },
) {
  const [{ config }, update] = useHudStatus(active);
  const emojiStyle = useSetting("emojiStyle");
  const percent = (value: number) => `${Math.round(value * 100)}%`;
  return (
    <SettingsPage showGuides={showGuides}>
      <ToggleSetting
        row={0}
        span={1}
        title="On the HUD"
        hint="At the edge of your view"
        value={config.hud}
        onChange={(hud) => update({ hud })}
      />
      <ToggleSetting
        row={0}
        col={1}
        span={1}
        title="In the World"
        hint="Nameplates, chat, labels"
        value={config.spatial}
        onChange={(spatial) => update({ spatial })}
      />
      <SettingCell row={1} title="Corner" hint="Where the HUD messages stack up" controlCols={6}>
        <Choice
          value={config.corner}
          options={CORNER_OPTIONS}
          onChange={(corner) => update({ corner })}
        />
      </SettingCell>
      <ToggleSetting
        row={2}
        col={1}
        span={1}
        title="Half-Life 2 Sounds"
        hint={gameSoundsFound() ? "From your copy of the game" : "Needs GMod or HL2, using similar"}
        value={config.gameSounds && gameSoundsFound()}
        onChange={(gameSounds) => update({ gameSounds })}
      />
      <SettingCell row={2} span={1} title="Volume" hint="0% is silent" controlCols={3}>
        <Slider
          value={config.volume}
          min={0}
          max={1}
          step={0.1}
          format={percent}
          onChange={(volume) => update({ volume })}
        />
      </SettingCell>
      <SettingCell row={3} span={1} title="Size" hint="Everywhere" controlCols={3}>
        <Slider
          value={config.size}
          min={SIZE_RANGE[0]}
          max={SIZE_RANGE[1]}
          step={0.1}
          format={percent}
          onChange={(size) => update({ size })}
        />
      </SettingCell>
      <SettingCell row={3} col={1} span={1} title="Time" hint="On screen" controlCols={3}>
        <Slider
          value={config.seconds}
          min={SECONDS_RANGE[0]}
          max={SECONDS_RANGE[1]}
          step={1}
          format={(value) => `${Math.round(value)} s`}
          onChange={(seconds) => update({ seconds })}
        />
      </SettingCell>
      <SettingCell row={4} title="Emoji" hint={EMOJI_HINTS[emojiStyle]} controlCols={5}>
        <Choice
          value={emojiStyle}
          options={EMOJI_OPTIONS}
          onChange={(style) => setSetting("emojiStyle", style)}
        />
      </SettingCell>
      <SettingCell row={5} title="Try It" hint="Samples" controlCols={8}>
        <Buttons
          buttons={[
            { label: "HINT", onClick: () => show({ text: "This is a hint", kind: "hint" }) },
            {
              label: "ERROR",
              onClick: () => show({ text: "You've hit the Props limit!", kind: "error" }),
            },
            { label: "UNDO", onClick: () => show({ text: "Undone Prop", kind: "undo" }) },
            { label: "EMOJI", onClick: () => show({ text: "🤝 Ellie connected" }) },
            { label: "WORLD", onClick: showSample },
          ]}
        />
      </SettingCell>
    </SettingsPage>
  );
}
