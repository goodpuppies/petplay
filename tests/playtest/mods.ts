/**
 * Mods playtest: the built-in VRChat mod (`mods/vrc/`) adds its settings categories, and
 * Settings → Mods turns it off and on again, taking everything it added with it.
 *
 * Run with `deno task playtest mods`.
 */
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { getSetting } from "../../classes/settings.ts";
import {
  closeSettingsWindow,
  openSettingsWindow,
  settingsControl,
  settingsWindow,
} from "./lib/steps.ts";

const sidebarHas = (ctx: PlaytestContext, label: string) => {
  const window = settingsWindow(ctx);
  return window != null && ctx.textObject(window, label) != null;
};

export const steps: PlaytestStep[] = [
  {
    name: "vrchat-mod-loaded",
    run: async (ctx) => {
      if (!await openSettingsWindow(ctx, "OSC", "OSCQuery Driver")) return;
      ctx.expect(sidebarHas(ctx, "Camera"), "the VRChat mod adds Camera to the sidebar");
    },
  },
  {
    name: "turn-off",
    run: async (ctx) => {
      if (!await openSettingsWindow(ctx, "Mods", "VRChat")) return;
      if (!await settingsControl(ctx, "VRChat", "OFF")) return;
      await ctx.waitFor(
        () => getSetting("disabledMods").includes("vrc"),
        "OFF writes the mod's id to disabledMods",
      );
      await ctx.waitFor(() => !sidebarHas(ctx, "OSC"), "OSC leaves the sidebar");
      ctx.expect(!sidebarHas(ctx, "Camera"), "and so does Camera");
    },
  },
  {
    name: "turn-on",
    run: async (ctx) => {
      if (!await settingsControl(ctx, "VRChat", "ON")) return;
      await ctx.waitFor(() => sidebarHas(ctx, "OSC"), "ON brings OSC back");
      ctx.expect(sidebarHas(ctx, "Camera"), "and Camera");
      ctx.expect(!getSetting("disabledMods").includes("vrc"), "and clears disabledMods");
      await closeSettingsWindow(ctx);
    },
  },
];
