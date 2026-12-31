/** The mod's settings, in `hands-frame.json` in PetPlay's config folder. */
export type HandsFrameConfig = {
  /** Every picture goes on the clipboard, without pressing Copy. */
  copyAutomatically: boolean;
  /** Every picture that PetPlay takes is saved, without pressing Save. VRChat saves its own. */
  saveAutomatically: boolean;
  /** The frame stays after a picture, and the pictures are shown once it is let go. */
  severalPictures: boolean;
  /** A turned frame that is nearly level is level. */
  snapToLevel: boolean;
  /** How hard to squeeze both grips for the frame, on controllers that measure it: 0.05 to 0.95. */
  grabThreshold: number;
};

/** `modMessages.ts` channel: the settings, when `webxr` or the mod starts and when they change. */
export const CONFIG_CHANNEL = "hands-frame-config";
export const GRAB_THRESHOLD = { least: 0.05, most: 0.95 };

export const DEFAULT_CONFIG: HandsFrameConfig = {
  copyAutomatically: false,
  saveAutomatically: false,
  severalPictures: false,
  snapToLevel: false,
  // Lighter than PetPlay's own: the frame is held for longer than a window.
  grabThreshold: 0.35,
};

type Toggle = Exclude<keyof HandsFrameConfig, "grabThreshold">;

/** A valid config from a file or a message; bad or missing fields take their defaults. */
export function sanitizeConfig(raw: unknown): HandsFrameConfig {
  const given = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const { grabThreshold } = given;
  const toggle = (name: Toggle) => {
    const value = given[name];
    return typeof value === "boolean" ? value : DEFAULT_CONFIG[name];
  };
  return {
    copyAutomatically: toggle("copyAutomatically"),
    saveAutomatically: toggle("saveAutomatically"),
    severalPictures: toggle("severalPictures"),
    snapToLevel: toggle("snapToLevel"),
    grabThreshold: typeof grabThreshold === "number" && Number.isFinite(grabThreshold)
      ? Math.min(GRAB_THRESHOLD.most, Math.max(GRAB_THRESHOLD.least, grabThreshold))
      : DEFAULT_CONFIG.grabThreshold,
  };
}
