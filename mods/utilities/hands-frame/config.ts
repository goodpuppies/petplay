/** The mod's settings, in `hands-frame.json` in PetPlay's config folder. */
export type HandsFrameConfig = {
  /** Every picture goes on the clipboard, without pressing Copy. */
  copyAutomatically: boolean;
};

export const DEFAULT_CONFIG: HandsFrameConfig = { copyAutomatically: false };

/** A valid config from a file or a message; bad or missing fields take their defaults. */
export function sanitizeConfig(raw: unknown): HandsFrameConfig {
  const { copyAutomatically } = (raw && typeof raw === "object" ? raw : {}) as Record<
    string,
    unknown
  >;
  return {
    copyAutomatically: typeof copyAutomatically === "boolean"
      ? copyAutomatically
      : DEFAULT_CONFIG.copyAutomatically,
  };
}
