/**
 * The mods PetPlay knows about (`markdown/petplay-modloader/README.md`).
 *
 * A mod is a folder with a `mod.json` and its code. Two places hold them:
 *
 * - **built in:** the folders of `mods/` listed in `builtinMods.ts`, embedded in release builds
 *   (`utils/build.ts`); the rest of `mods/` (`example/`) is source to copy;
 * - **user:** `mods/` in `configDir()`, read only with the `userMods` setting on (Settings →
 *   Mods → User mods).
 *
 * The folder name is the mod's id. A user mod with a built-in mod's id replaces it, so a tweaked
 * copy of a built-in mod is made by copying its folder. The `disabledMods` setting lists ids
 * that are installed but not loaded.
 *
 * `mod.json`:
 *
 * ```json
 * { "name": "VRChat", "description": "…", "main": "mod.ts" }
 * ```
 *
 * Only metadata and the entry: what a mod changes is decided by its code. `main` runs in the
 * mod's own actor (`petplay/modHost.ts`), whose default export receives the mod's handle
 * (`mod.ts`). Modules import PetPlay's own code through the `@petplay/` import-map alias, which
 * works from any folder.
 */
import { basename, dirname, join, resolve, toFileUrl } from "@std/path";
import { configDir } from "../appPaths.ts";
import { getSetting } from "../settings.ts";
import { featureEnabled, type FeatureFlag } from "../featureFlags.ts";
import { BUILTIN_MOD_DIRS, BUILTIN_MOD_FLAGS } from "./builtinMods.ts";

export type ModSource = "builtin" | "user";

export type ModInfo = {
  id: string;
  name: string;
  description: string;
  source: ModSource;
  /** The folder, as a `file:` URL ending in `/`. */
  dir: string;
  /** The entry module's URL (`main`); `null` for a mod with nothing to run. */
  main: string | null;
  /** A user mod that replaces the built-in mod with the same id. */
  replacesBuiltin: boolean;
  /** Why the mod cannot load (bad `mod.json`); it is listed but not mounted. */
  error: string | null;
};

const BUILTIN_DIR = new URL("../../mods/", import.meta.url);

export function userModsDir(): string {
  return join(configDir(), "mods");
}

let cached: ModInfo[] | null = null;

/** The mods found at first use, or after `rescanMods`. Built-in first, then user, by id. */
export function listMods(): readonly ModInfo[] {
  cached ??= scan();
  return cached;
}

export function rescanMods(): readonly ModInfo[] {
  cached = null;
  return listMods();
}

/**
 * Resolve a user-supplied path (either a mod folder or its `mod.json`) to an absolute folder path.
 */
export function resolveModFolder(inputPath: string): string {
  const abs = resolve(inputPath);
  return basename(abs) === "mod.json" ? dirname(abs) : abs;
}

/** Read and parse a single mod folder from an arbitrary path. */
export function readModFolder(folderPath: string, source: ModSource = "user"): ModInfo {
  const abs = resolveModFolder(folderPath);
  const id = basename(abs);
  const url = dirUrl(abs);
  try {
    const text = Deno.readTextFileSync(new URL("mod.json", url));
    return parseManifest(id, url, source, text);
  } catch (error) {
    return {
      id,
      name: id,
      description: "",
      source,
      dir: url.href,
      main: null,
      replacesBuiltin: false,
      error: `could not read mod.json: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** The built-in mods to list: not those whose feature flag is off. */
export function shownBuiltinModDirs(enabled: (flag: FeatureFlag) => boolean): string[] {
  return BUILTIN_MOD_DIRS.filter((dir) => {
    const flag = BUILTIN_MOD_FLAGS[dir.split("/").pop()!];
    return flag == null || enabled(flag);
  });
}

function scan(): ModInfo[] {
  if (!getSetting("userMods")) return [];
  const builtin = shownBuiltinModDirs(featureEnabled).flatMap((dir) =>
    readMod(new URL(`${dir}/`, BUILTIN_DIR), dir.split("/").pop()!, "builtin") ?? []
  );
  const user = scanDir(dirUrl(userModsDir()), "user");
  const extraPaths = getSetting("extraModPaths");
  const extra: ModInfo[] = [];
  for (const path of extraPaths) {
    extra.push(readModFolder(path, "user"));
  }
  // Later entries win on id collision: extra (--add-mod) overrides user folder, both override builtin.
  const byId = new Map<string, ModInfo>();
  for (const mod of builtin) byId.set(mod.id, mod);
  for (const mod of [...user, ...extra]) {
    mod.replacesBuiltin = builtin.some((b) => b.id === mod.id);
    byId.set(mod.id, mod);
  }
  const result = [...byId.values()];
  result.sort((a, b) => {
    if (a.source !== b.source) return a.source === "builtin" ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
  return result;
}

function dirUrl(path: string): URL {
  const url = toFileUrl(path);
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function scanDir(dir: URL, source: ModSource): ModInfo[] {
  let names: string[];
  try {
    names = [...Deno.readDirSync(dir)]
      .filter((entry) => entry.isDirectory || entry.isSymlink)
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
  const mods: ModInfo[] = [];
  for (const id of names) {
    const mod = readMod(new URL(`${encodeURIComponent(id)}/`, dir), id, source);
    if (mod) mods.push(mod);
  }
  return mods;
}

/** Null for a folder without `mod.json`, which is not a mod. */
function readMod(dir: URL, id: string, source: ModSource): ModInfo | null {
  let text: string;
  try {
    text = Deno.readTextFileSync(new URL("mod.json", dir));
  } catch {
    return null;
  }
  return parseManifest(id, dir, source, text);
}

/** Exported for tests. */
export function parseManifest(
  id: string,
  dir: URL,
  source: ModSource,
  text: string,
): ModInfo {
  const info: ModInfo = {
    id,
    name: id,
    description: "",
    source,
    dir: dir.href,
    main: null,
    replacesBuiltin: false,
    error: null,
  };
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    info.error = `mod.json is not JSON: ${error instanceof Error ? error.message : error}`;
    return info;
  }
  if (manifest == null || typeof manifest !== "object" || Array.isArray(manifest)) {
    info.error = "mod.json must be an object";
    return info;
  }
  const { name, description, main } = manifest as Record<string, unknown>;
  if (typeof name === "string" && name.trim() !== "") info.name = name;
  if (typeof description === "string") info.description = description;
  if (main != null) {
    if (typeof main !== "string" || main === "" || main.startsWith("/") || main.includes("..")) {
      info.error = 'mod.json "main" must be a file inside the mod\'s folder';
      return info;
    }
    info.main = new URL(main, dir).href;
  }
  return info;
}
