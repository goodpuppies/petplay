/**
 * Settings search as VR runs it: the window is in the `settingsUi` actor, the keyboard in `webxr`.
 * A click on the field brings the keys over, and closing the window gives the keyboard back.
 * Run with `deno task playtest settings-search-split`.
 */
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import {
  focusedKeyboard,
  setSceneKeyboard,
  typeLikeSceneKeyboard,
} from "../../classes/environment/keyboard/keyboardFocus.ts";
import { setSettingsWindowOpen } from "../../classes/environment/settingsWindowStore.ts";
import type { KeyboardLogicEvent } from "../../classes/environment/keyboard/types.ts";
import { type Split, useSplit } from "./lib/split.ts";
import { laserClick } from "./lib/steps.ts";

const key = (scanCodeHex: string, char?: string) =>
  typeLikeSceneKeyboard({ kind: "key", scanCode: 0, scanCodeHex, char, pressed: true });

async function shows(ctx: PlaytestContext, split: Split, text: string, message: string) {
  return await ctx.waitFor(
    async () => (await split.texts("settings:")).some((t) => t.text === text),
    message,
    5000,
  );
}

export const steps: PlaytestStep[] = [
  {
    name: "search",
    run: async (ctx) => {
      const split = await useSplit(ctx);
      if (!split || !ctx.expect(split.settings, "settingsUi started")) return;
      const desktop: KeyboardLogicEvent[] = [];
      setSceneKeyboard(focusedKeyboard((event) => void desktop.push(event)));
      setSettingsWindowOpen(true);
      if (!await shows(ctx, split, "Search", "the window has a search field")) return;
      const field = (await split.texts("settings:")).find((t) => t.text === "Search")!;
      const surface = (await split.surface("settings:"))!;
      const from = surface.normal.clone().multiplyScalar(0.6).add(field.at);
      await laserClick(ctx, field.at, "right", from);
      if (!await shows(ctx, split, "Type to Search", "clicking it starts a search")) return;
      for (const char of "typing") key("1E", char);
      await shows(ctx, split, "Typing Sounds", "the keys reach it and find a setting");
      ctx.expect(desktop.length === 0, "and none reach the desktop");
      setSettingsWindowOpen(false);
      await ctx.waitFor(() => {
        desktop.length = 0;
        key("1E", "a");
        return desktop.length === 1;
      }, "closing the window gives the keyboard back");
    },
  },
];
