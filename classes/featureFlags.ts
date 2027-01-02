/**
 * Feature flags: features that are not ready for users yet.
 *
 * Runs from a checkout have every flag on. Release builds (the `deno compile` binary) have them
 * off, so an unfinished feature is hidden entirely, unless the process is started with
 * `--dev-allflags` or the flag's own argument (`--dev-camera`, …). `--dev-noflags` turns them all
 * off in a checkout, to see what a release user sees.
 *
 * Not `NODE_ENV`: a developer's own `.env` may set `NODE_ENV=production` for React's production
 * build, and that run is still a checkout.
 *
 * Arguments and environment are fixed for the process, so each flag is resolved once.
 */
export const FEATURE_FLAGS = {
  camera: {
    arg: "--dev-camera",
    label: "VRC camera: stream layer, calibration, OSC tracker and camera-origin recovery",
  },
  handTracking: {
    arg: "--dev-handtrack",
    label: "Optical hand tracking from SteamVR skeletal input",
  },
  experimentalText: {
    arg: "--dev-text",
    label: "Comparison text renderers (PATH, WIND)",
  },
  voiceTyping: {
    arg: "--dev-voice-typing",
    label: "The Voice Typing mod; still off until turned on in Settings → Mods",
  },
} as const;

export type FeatureFlag = keyof typeof FEATURE_FLAGS;

export type FeatureFlagInputs = {
  args: readonly string[];
  /** A compiled release build, as opposed to a run from a checkout. */
  release: boolean;
};

export function resolveFeatureFlags(
  { args, release }: FeatureFlagInputs,
): Record<FeatureFlag, boolean> {
  const all = args.includes("--dev-allflags");
  const none = args.includes("--dev-noflags");
  const out = {} as Record<FeatureFlag, boolean>;
  for (const [flag, spec] of Object.entries(FEATURE_FLAGS) as [FeatureFlag, { arg: string }][]) {
    out[flag] = args.includes(spec.arg) || (!none && (all || !release));
  }
  return out;
}

const RESOLVED = resolveFeatureFlags({
  args: Deno.args,
  release: Deno.build.standalone,
});

export function featureEnabled(flag: FeatureFlag): boolean {
  return RESOLVED[flag];
}
