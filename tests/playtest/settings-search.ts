/**
 * Settings search: the field takes the VR keyboard away from the desktop, finds settings on pages
 * that were never opened, a mod's too, and opens the one picked. Run with
 * `deno task playtest settings-search`.
 */
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { typeLikeSceneKeyboard } from "../../classes/environment/keyboard/keyboardFocus.ts";
import {
  closeSettingsWindow,
  openSettingsWindow,
  settingsPart,
  settingsSidebarClick,
} from "./lib/steps.ts";

const key = (scanCodeHex: string, char?: string) =>
  typeLikeSceneKeyboard({ kind: "key", scanCode: 0, scanCodeHex, char, pressed: true });
const type = (text: string) => {
  for (const char of text) key(char === " " ? "39" : "1E", char);
};
const onPage = (ctx: PlaytestContext, text: string) => {
  const page = settingsPart(ctx, "settingsPage");
  return page && ctx.textObject(page, text);
};

export const steps: PlaytestStep[] = [
  {
    name: "search",
    run: async (ctx) => {
      if (!await openSettingsWindow(ctx, "General", "Haptics")) return;
      if (!await settingsSidebarClick(ctx, "Search")) return;
      await ctx.waitFor(() => onPage(ctx, "Type to Search"), "the field opens the results");
      type("typing");
      await ctx.waitFor(() => onPage(ctx, "Typing Sounds"), "a setting on an unopened page shows");
      key("1C");
      await ctx.waitFor(() => onPage(ctx, "Keyboard Layout"), "Enter opens its page");
    },
  },
  {
    name: "search-mods",
    run: async (ctx) => {
      if (!await settingsSidebarClick(ctx, "Search")) return;
      type("vrchat osc");
      if (!await ctx.waitFor(() => onPage(ctx, "VRChat OSC"), "a mod's setting shows")) return;
      await ctx.clickObject(onPage(ctx, "VRChat OSC")!, settingsPart(ctx, "settingsPage")!);
      const sidebar = () => settingsPart(ctx, "settingsSidebar")!;
      await ctx.waitFor(() => ctx.textObject(sidebar(), "All Mods"), "picking it goes to Mods");
      ctx.expect(onPage(ctx, "VRChat OSC"), "and to its page");
    },
  },
  {
    name: "cancel",
    run: async (ctx) => {
      if (!await settingsSidebarClick(ctx, "Search")) return;
      type("zzz");
      await ctx.waitFor(() => onPage(ctx, "Nothing Found"), "nonsense finds nothing");
      key("01");
      await ctx.waitFor(() => !onPage(ctx, "Nothing Found"), "Escape closes the search");
      await closeSettingsWindow(ctx);
    },
  },
];
