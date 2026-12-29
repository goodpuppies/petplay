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
import { isPhoneView } from "@petplay/classes/phoneView.ts";
import { setSetting, useSetting } from "@petplay/classes/settings.ts";
import type { HudMessage, SpatialMessage } from "@petplay/classes/toasterTypes.ts";
import { SECONDS_RANGE } from "./config.ts";
import { TOASTER_LOADED } from "./loaded.ts";
import { send, useToasterStatus } from "./pageState.ts";

const EMOJI_OPTIONS: { value: EmojiStyle; label: string }[] = [
  { value: "twemoji", label: "Twemoji" },
  { value: "noto", label: "Noto" },
];
/** Twemoji's license asks for the credit. */
const EMOJI_HINTS: Record<EmojiStyle, string> = {
  noto: "Noto Color Emoji by Google",
  twemoji: "Twemoji by Twitter, CC BY 4.0",
};

const show = (message: HudMessage) => void send("SHOW", message);

/** A nameplate with a line of chat above it, in the middle of the playspace. */
function showSample(): void {
  // A phone looks at Settings from the middle: there it is above the window.
  const position = isPhoneView() ? [0, 1.95, -1.15] as const : [0, 1.7, 0] as const;
  const at = { group: "sample", position, seconds: 10 } as const;
  const messages: SpatialMessage[] = [
    { ...at, id: "sample-name", style: "nameplate", text: "Sample", color: "#ffd24a" },
    { ...at, id: "sample-chat", style: "chat", text: "hi, I am standing here", sound: true },
  ];
  for (const message of messages) void send("SHOWSPATIAL", message);
}

export default function MessagesPage(
  { showGuides, active }: { showGuides: boolean; active: boolean },
) {
  const [{ config }, update] = useToasterStatus(active);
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
      <SettingCell row={1} title="Volume" hint="0% is silent" controlCols={6}>
        <Slider
          value={config.volume}
          min={0}
          max={1}
          step={0.1}
          format={percent}
          onChange={(volume) => update({ volume })}
        />
      </SettingCell>
      <SettingCell row={2} title="Time" hint="How long they stay" controlCols={6}>
        <Slider
          value={config.seconds}
          min={SECONDS_RANGE[0]}
          max={SECONDS_RANGE[1]}
          step={1}
          format={(value) => `${Math.round(value)} s`}
          onChange={(seconds) => update({ seconds })}
        />
      </SettingCell>
      <SettingCell row={3} title="Emoji" hint={EMOJI_HINTS[emojiStyle]} controlCols={5}>
        <Choice
          value={emojiStyle}
          options={EMOJI_OPTIONS}
          onChange={(style) => setSetting("emojiStyle", style)}
        />
      </SettingCell>
      <SettingCell row={4} title="Try It" hint="Samples" controlCols={8}>
        <Buttons
          buttons={[
            { label: "HINT", onClick: () => show({ text: "This is a hint", kind: "hint" }) },
            {
              label: "ERROR",
              onClick: () => show({ text: "You've hit the Props limit!", kind: "error" }),
            },
            { label: "UNDO", onClick: () => show({ text: "Undone Prop", kind: "undo" }) },
            { label: "EMOJI", onClick: () => show({ text: "🤝 Ellie connected" }) },
            { label: "TOAST", onClick: () => show(TOASTER_LOADED) },
            { label: "WORLD", onClick: showSample },
          ]}
        />
      </SettingCell>
    </SettingsPage>
  );
}
