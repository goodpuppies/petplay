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
  /** Pictures have the middle of the frame, this much larger: 1 to 2. */
  zoom: number;
  /** Photos are focused this far behind the dot, in VRChat's metres: 0 to 0.5. */
  focusOffset: number;
};

/** `modMessages.ts` channel: the settings, when `webxr` or the mod starts and when they change. */
export const CONFIG_CHANNEL = "hands-frame-config";
export const GRAB_THRESHOLD = { least: 0.05, most: 0.95 };
export const ZOOM = { least: 1, most: 2 };
export const FOCUS_OFFSET = { least: 0, most: 0.5 };

export const DEFAULT_CONFIG: HandsFrameConfig = {
  copyAutomatically: false,
  saveAutomatically: false,
  severalPictures: false,
  snapToLevel: false,
  // Lighter than PetPlay's own: the frame is held for longer than a window.
  grabThreshold: 0.35,
  zoom: 1,
  focusOffset: 0,
};

type Amount = "grabThreshold" | "zoom" | "focusOffset";
type Toggle = Exclude<keyof HandsFrameConfig, Amount>;

/** A valid config from a file or a message; bad or missing fields take their defaults. */
export function sanitizeConfig(raw: unknown): HandsFrameConfig {
  const given = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const toggle = (name: Toggle) => {
    const value = given[name];
    return typeof value === "boolean" ? value : DEFAULT_CONFIG[name];
  };
  const number = (
    name: Amount,
    { least, most }: { least: number; most: number },
  ) => {
    const value = given[name];
    return typeof value === "number" && Number.isFinite(value)
      ? Math.min(most, Math.max(least, value))
      : DEFAULT_CONFIG[name];
  };
  return {
    copyAutomatically: toggle("copyAutomatically"),
    saveAutomatically: toggle("saveAutomatically"),
    severalPictures: toggle("severalPictures"),
    snapToLevel: toggle("snapToLevel"),
    grabThreshold: number("grabThreshold", GRAB_THRESHOLD),
    zoom: number("zoom", ZOOM),
    focusOffset: number("focusOffset", FOCUS_OFFSET),
  };
}
