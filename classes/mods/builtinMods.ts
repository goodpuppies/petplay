import type { FeatureFlag } from "../featureFlags.ts";

/**
 * The mods that ship with PetPlay, by folder under `mods/`. Only these are embedded in release
 * builds (`utils/build.ts`) and loaded as built in (`catalog.ts`). A mod's id is the last part, so
 * moving one to another group changes nothing for its users.
 *
 * - `system/`: part of PetPlay as people know it; on by default.
 * - `utilities/`: tools for one person; usually not shared. `utilities/example` is source to copy.
 * - `apps/`: things in the scene, usually shared with others; `apps/cube` is source to copy.
 */
export const BUILTIN_MOD_DIRS: readonly string[] = [
  "system/toaster",
  "system/vrc",
  "utilities/ambient-brightness",
  "utilities/better-boundary",
  "utilities/hands-frame",
  "utilities/voice-typing",
];

/** Built-in mods that are not listed at all without their feature flag (`featureFlags.ts`), by id. */
export const BUILTIN_MOD_FLAGS: Readonly<Record<string, FeatureFlag>> = {
  "voice-typing": "voiceTyping",
};

/** Built-in mods that ship disabled by default (`settings.ts` `disabledMods` default). */
export const DEFAULT_DISABLED_BUILTIN_MODS: readonly string[] = [
  "better-boundary",
  "ambient-brightness",
  "voice-typing",
  "hands-frame",
];

/** Those from before `offeredMods` (`settings.ts`) was written, for files without it. */
export const FIRST_DEFAULT_DISABLED_MODS: readonly string[] = [
  "better-boundary",
  "ambient-brightness",
];
