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
import { join, toFileUrl } from "@std/path";
import { configDir } from "../appPaths.ts";
import { getSetting } from "../settings.ts";
import { BUILTIN_MODS } from "./builtinMods.ts";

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

function scan(): ModInfo[] {
  const builtin = scanDir(BUILTIN_DIR, "builtin").filter((mod) => BUILTIN_MODS.includes(mod.id));
  const user = getSetting("userMods") ? scanDir(dirUrl(userModsDir()), "user") : [];
  const userIds = new Set(user.map((mod) => mod.id));
  for (const mod of user) mod.replacesBuiltin = builtin.some((b) => b.id === mod.id);
  return [...builtin.filter((mod) => !userIds.has(mod.id)), ...user];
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
    const modDir = new URL(`${encodeURIComponent(id)}/`, dir);
    let text: string;
    try {
      text = Deno.readTextFileSync(new URL("mod.json", modDir));
    } catch {
      continue; // Not a mod: a folder without mod.json.
    }
    mods.push(parseManifest(id, modDir, source, text));
  }
  return mods;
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
