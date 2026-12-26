import { getSetting } from "./settings.ts";
import { featureEnabled } from "./featureFlags.ts";

export type TextRenderingSettings = {
  renderer: "msdf" | "pathfinder" | "glyph" | "windfoil";
  panoramaFilter: "linear" | "catmull-rom";
  /** Optional for older scene producers; defaults preserve original glyph coverage. */
  glyphCoverageExponent?: number;
  glyphWeightPixels?: number;
  glyphAaWidth?: number;
};

/**
 * Vector (Pathfinder) and Windfoil are comparison renderers behind the `experimentalText` feature
 * flag (classes/featureFlags.ts): shown in development, hidden in release builds unless started
 * with `--dev-text` / `--dev-allflags` or `PETPLAY_EXPERIMENTAL_TEXT=1`.
 * Glyph is the vector renderer releases keep.
 */
export function experimentalTextRenderersShown(): boolean {
  return EXPERIMENTAL_SHOWN;
}

// The environment is fixed for the process, and the renderer is resolved every frame.
const EXPERIMENTAL_SHOWN = Deno.env.get("PETPLAY_EXPERIMENTAL_TEXT") === "1" ||
  featureEnabled("experimentalText");

const EXPERIMENTAL_RENDERERS = new Set(["pathfinder", "windfoil"]);

const SESSION_TEXT_RENDERER =
  Deno.args.find((arg) => arg.startsWith("--text-renderer="))?.split("=")[1] ??
    Deno.env.get("PETPLAY_TEXT_RENDERER");
const DEFAULT_TEXT_RENDERER: TextRenderingSettings["renderer"] =
  SESSION_TEXT_RENDERER === "pathfinder" || SESSION_TEXT_RENDERER === "glyph" ||
    SESSION_TEXT_RENDERER === "windfoil"
    ? SESSION_TEXT_RENDERER
    : "msdf";
const DEFAULT_PANORAMA_FILTER: TextRenderingSettings["panoramaFilter"] =
  Deno.env.get("PETPLAY_PANORAMA_FILTER") === "catmull-rom" ? "catmull-rom" : "linear";

let cachedTextRenderingSettings: TextRenderingSettings | null = null;

/** Resolve in the scene producer; send the result to all render consumers. */
export function getTextRenderingSettings(): TextRenderingSettings {
  const chosen = getSetting("textRenderer") ?? DEFAULT_TEXT_RENDERER;
  const renderer = EXPERIMENTAL_RENDERERS.has(chosen) && !experimentalTextRenderersShown()
    ? "msdf"
    : chosen;
  const panoramaFilter = getSetting("panoramaFilter") ?? DEFAULT_PANORAMA_FILTER;
  const glyphAaWidth = getSetting("glyphAaWidth");
  const glyphCoverageExponent = getSetting("glyphCoverageExponent");
  const glyphWeightPixels = getSetting("glyphWeightPixels");
  if (
    cachedTextRenderingSettings !== null &&
    cachedTextRenderingSettings.renderer === renderer &&
    cachedTextRenderingSettings.panoramaFilter === panoramaFilter &&
    cachedTextRenderingSettings.glyphAaWidth === glyphAaWidth &&
    cachedTextRenderingSettings.glyphCoverageExponent === glyphCoverageExponent &&
    cachedTextRenderingSettings.glyphWeightPixels === glyphWeightPixels
  ) {
    return cachedTextRenderingSettings;
  }
  cachedTextRenderingSettings = {
    glyphAaWidth,
    glyphCoverageExponent,
    glyphWeightPixels,
    // A choice saved in a development run falls back where its renderer is hidden.
    renderer,
    panoramaFilter,
  };
  return cachedTextRenderingSettings;
}

export function pathfinderTextAvailable(): boolean {
  if (Deno.build.os !== "linux") return false;
  try {
    return Deno.statSync(new URL("../resources/libpetplay_pathfinder_text.so", import.meta.url))
      .isFile;
  } catch {
    return false;
  }
}

/**
 * Glyph draws in TypeScript from the baked fonts in resources/fonts/glyph (see
 * classes/glyphText.ts), so it needs no native library and works on every platform.
 */
export function glyphTextAvailable(): boolean {
  try {
    return ["roboto.font.glb", "icons.font.glb", "arimo.font.glb"].every((file) =>
      Deno.statSync(new URL(`../resources/fonts/glyph/${file}`, import.meta.url)).isFile
    );
  } catch {
    return false;
  }
}

export function windfoilTextAvailable(): boolean {
  if (!pathfinderTextAvailable()) return false;
  try {
    const lib = Deno.dlopen(
      new URL("../resources/libpetplay_pathfinder_text.so", import.meta.url),
      {
        pp_windfoil_create: { parameters: [], result: "pointer" },
      },
    );
    lib.close();
    return true;
  } catch {
    return false;
  }
}
