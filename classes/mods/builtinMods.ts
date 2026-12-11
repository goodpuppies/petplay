/**
 * The mods that ship with PetPlay, by folder name under `mods/`. Only these are embedded in
 * release builds (`utils/build.ts`) and loaded as built in (`catalog.ts`); other folders in
 * `mods/`, such as `example/`, are source to copy into the user mods folder.
 */
export const BUILTIN_MODS: readonly string[] = ["vrc"];
