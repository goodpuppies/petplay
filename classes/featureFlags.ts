/**
 * Feature flags: features that are not ready for users yet.
 *
 * Development runs (anything without `NODE_ENV=production`, which `release.env` bakes into release
 * builds) have every flag on. Release builds have them off, so an unfinished feature is hidden
 * entirely, unless the process is started with `--dev-allflags` or the flag's own argument
 * (`--dev-camera`, …). `--dev-noflags` turns them all off in a development run, to see what a
 * release user sees.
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
} as const;

export type FeatureFlag = keyof typeof FEATURE_FLAGS;

export type FeatureFlagInputs = {
  args: readonly string[];
  production: boolean;
};

export function resolveFeatureFlags(
  { args, production }: FeatureFlagInputs,
): Record<FeatureFlag, boolean> {
  const all = args.includes("--dev-allflags");
  const none = args.includes("--dev-noflags");
  const out = {} as Record<FeatureFlag, boolean>;
  for (const [flag, spec] of Object.entries(FEATURE_FLAGS) as [FeatureFlag, { arg: string }][]) {
    out[flag] = args.includes(spec.arg) || (!none && (all || !production));
  }
  return out;
}

const RESOLVED = resolveFeatureFlags({
  args: Deno.args,
  production: Deno.env.get("NODE_ENV") === "production",
});

export function featureEnabled(flag: FeatureFlag): boolean {
  return RESOLVED[flag];
}
