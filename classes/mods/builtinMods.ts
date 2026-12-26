/**
 * The mods that ship with PetPlay, by folder name under `mods/`. Only these are embedded in
 * release builds (`utils/build.ts`) and loaded as built in (`catalog.ts`); other folders in
 * `mods/`, such as `example/`, are source to copy into the user mods folder.
 */
export const BUILTIN_MODS: readonly string[] = [
  "vrc",
  "better-boundary",
  "ambient-brightness",
  "hud-messages",
];

/** Built-in mods that ship disabled by default (`settings.ts` `disabledMods` default). */
export const DEFAULT_DISABLED_BUILTIN_MODS: readonly string[] = [
  "better-boundary",
  "ambient-brightness",
  "hud-messages",
];
