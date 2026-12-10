/**
 * Mods playtest: the built-in VRChat mod (`mods/vrc/`) adds its settings categories and wrist page,
 * and Settings → Mods turns it off and on again, taking everything it added with it.
 *
 * Run with `deno task playtest mods`.
 */
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { getSetting } from "../../classes/settings.ts";
import { wristPages } from "../../classes/mods/contributions.ts";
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
const wristHasCamera = () => wristPages.get().some((page) => page.id === "camera");

export const steps: PlaytestStep[] = [
  {
    name: "vrchat-mod-loaded",
    run: async (ctx) => {
      if (!await openSettingsWindow(ctx, "OSC", "OSCQuery Driver")) return;
      ctx.expect(sidebarHas(ctx, "Camera"), "the VRChat mod adds Camera to the sidebar");
      await ctx.waitFor(wristHasCamera, "and the CAMERA page to the wrist");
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
      await ctx.waitFor(() => !wristHasCamera(), "the wrist's CAMERA page goes too");
    },
  },
  {
    name: "turn-on",
    run: async (ctx) => {
      if (!await settingsControl(ctx, "VRChat", "ON")) return;
      await ctx.waitFor(() => sidebarHas(ctx, "OSC"), "ON brings OSC back");
      ctx.expect(sidebarHas(ctx, "Camera"), "and Camera");
      await ctx.waitFor(wristHasCamera, "and the wrist's CAMERA page");
      ctx.expect(!getSetting("disabledMods").includes("vrc"), "and clears disabledMods");
      await closeSettingsWindow(ctx);
    },
  },
];
