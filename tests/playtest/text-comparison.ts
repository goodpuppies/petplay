/**
 * Settings window → Text: each text renderer and glyph control, clicked with a synthetic
 * controller on an isolated --novr server, writes its setting and reaches the extracted IR.
 *
 * (The wrist's old Text comparison page, with its sample text and near/far probes, is no longer
 * reachable: the wrist's Settings tile opens the Settings window.)
 */
import type { PlaytestStep } from "../../utils/playtest.ts";
import { getSetting, setSetting } from "../../classes/settings.ts";
import { extractWebXRRaythreeUi } from "../../classes/webxrRaythreeUi.ts";
import { experimentalTextRenderersShown } from "../../classes/textRenderingSettings.ts";
import type * as THREE from "three";
import {
  closeSettingsWindow,
  openSettingsWindow,
  pill,
  settingsControl,
  settingsSlide,
  settingsWindow,
} from "./lib/steps.ts";

const near = (a: unknown, b: number) => typeof a === "number" && Math.abs(a - b) < 1e-6;

export const steps: PlaytestStep[] = [{
  name: "text-settings",
  run: async (ctx) => {
    const saved = {
      textRenderer: getSetting("textRenderer"),
      panoramaFilter: getSetting("panoramaFilter"),
      glyphAaWidth: getSetting("glyphAaWidth"),
      glyphWeightPixels: getSetting("glyphWeightPixels"),
    };
    try {
      if (!await openSettingsWindow(ctx, "Text", "Text Renderer")) return;
      // PATH and WIND are experimental: where they are hidden (production builds without
      // PETPLAY_EXPERIMENTAL_TEXT) picking one would render MSDF anyway, so it must not be offered.
      const experimental = experimentalTextRenderersShown();
      for (
        const [row, label, setting, value, offered] of [
          ["Text Renderer", "PATH", "textRenderer", "pathfinder", experimental],
          ["Text Renderer", "GLYPH", "textRenderer", "glyph", true],
          ["Text Renderer", "WIND", "textRenderer", "windfoil", experimental],
          ["Text Renderer", "MSDF", "textRenderer", "msdf", true],
          ["Panorama Sharpness", "SMOOTH", "panoramaFilter", "linear", true],
          ["Panorama Sharpness", "SHARP", "panoramaFilter", "catmull-rom", true],
        ] as const
      ) {
        if (!offered) {
          ctx.expect(
            pill(ctx, row, label, settingsWindow(ctx)!) == null,
            `${row} does not offer ${label}, which this build would not render`,
          );
          continue;
        }
        if (!await settingsControl(ctx, row, label)) return;
        await ctx.waitFor(() => getSetting(setting) === value, `${row}: ${label} sets ${value}`);
        const ui = extractWebXRRaythreeUi(ctx.scene() as THREE.Scene);
        ctx.expect(
          ui.textRendering?.renderer === getSetting("textRenderer"),
          `the selected renderer enters the IR (${row}: ${label})`,
        );
      }
      for (
        const [row, setting, step, min, max] of [
          ["Text Sharpness", "glyphAaWidth", 0.05, 0.5, 1],
          ["Text Thickness", "glyphWeightPixels", 0.01, 0, 0.25],
        ] as const
      ) {
        const before = getSetting(setting);
        // One notch away from the top end if it is there, then back.
        const sign = before + step <= max + 1e-6 ? 1 : -1;
        const at = (value: number) => (value - min) / (max - min);
        if (!await settingsSlide(ctx, row, at(before + sign * step))) return;
        await ctx.waitFor(
          () => near(Math.round((getSetting(setting) - before) * 100) / 100, sign * step),
          `${row}: the slider moves it one notch (${step})`,
        );
        const ui = extractWebXRRaythreeUi(ctx.scene() as THREE.Scene);
        ctx.expect(
          ui.textRendering?.glyphAaWidth === getSetting("glyphAaWidth") &&
            ui.textRendering?.glyphWeightPixels === getSetting("glyphWeightPixels"),
          `the glyph settings enter the IR (${row})`,
        );
        if (!await settingsSlide(ctx, row, at(before))) return;
        await ctx.waitFor(() => near(getSetting(setting), before), `${row}: and back`);
      }
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        setSetting(key as keyof typeof saved, value as never);
      }
      await closeSettingsWindow(ctx);
    }
  },
}];
