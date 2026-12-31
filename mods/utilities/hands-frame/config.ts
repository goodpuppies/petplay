/** The mod's settings, in `hands-frame.json` in PetPlay's config folder. */
export type HandsFrameConfig = {
  /** Every picture goes on the clipboard, without pressing Copy. */
  copyAutomatically: boolean;
  /** How hard to squeeze both grips for the frame, on controllers that measure it: 0.05 to 0.95. */
  grabThreshold: number;
};

/** `modMessages.ts` channel: the settings, when `webxr` or the mod starts and when they change. */
export const CONFIG_CHANNEL = "hands-frame-config";
export const GRAB_THRESHOLD = { least: 0.05, most: 0.95 };

export const DEFAULT_CONFIG: HandsFrameConfig = {
  copyAutomatically: false,
  // Lighter than PetPlay's own: the frame is held for longer than a window.
  grabThreshold: 0.35,
};

/** A valid config from a file or a message; bad or missing fields take their defaults. */
export function sanitizeConfig(raw: unknown): HandsFrameConfig {
  const { copyAutomatically, grabThreshold } =
    (raw && typeof raw === "object" ? raw : {}) as Record<
      string,
      unknown
    >;
  return {
    copyAutomatically: typeof copyAutomatically === "boolean"
      ? copyAutomatically
      : DEFAULT_CONFIG.copyAutomatically,
    grabThreshold: typeof grabThreshold === "number" && Number.isFinite(grabThreshold)
      ? Math.min(GRAB_THRESHOLD.most, Math.max(GRAB_THRESHOLD.least, grabThreshold))
      : DEFAULT_CONFIG.grabThreshold,
  };
}
