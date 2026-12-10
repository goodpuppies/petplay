/**
 * The mods PetPlay knows about (`markdown/petplay-modloader/README.md`).
 *
 * A mod is a folder with a `mod.json` and the modules it names. Two places hold them:
 *
 * - **built in:** `mods/` in the checkout, embedded in release builds (`utils/build.ts`);
 * - **user:** `mods/` in `configDir()`, read only with the `mods` feature flag on.
 *
 * The folder name is the mod's id. A user mod with a built-in mod's id replaces it, so a tweaked
 * copy of a built-in mod is made by copying its folder. The `disabledMods` setting lists ids
 * that are installed but not loaded.
 *
 * `mod.json`:
 *
 * ```json
 * { "name": "VRChat", "description": "…", "entries": { "settings": "settings.tsx", "wrist": "wrist.tsx" } }
 * ```
 *
 * Each entry is a module whose default export is a React component, mounted on that surface
 * while the mod is enabled (`ModSurface.tsx`). Modules import PetPlay's own code through the
 * `@petplay/` import-map alias, which works from any folder.
 */
import { join, toFileUrl } from "@std/path";
import { configDir } from "../appPaths.ts";
import { featureEnabled } from "../featureFlags.ts";

/** Where a mod's entry module is mounted. */
export const MOD_SURFACES = ["settings", "wrist"] as const;
export type ModSurfaceId = typeof MOD_SURFACES[number];

export type ModSource = "builtin" | "user";

export type ModInfo = {
  id: string;
  name: string;
  description: string;
  source: ModSource;
  /** The folder, as a `file:` URL ending in `/`. */
  dir: string;
  /** Entry module URLs by surface. */
  entries: Partial<Record<ModSurfaceId, string>>;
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
  const builtin = scanDir(BUILTIN_DIR, "builtin");
  const user = featureEnabled("mods") ? scanDir(dirUrl(userModsDir()), "user") : [];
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
    entries: {},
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
  const { name, description, entries } = manifest as Record<string, unknown>;
  if (typeof name === "string" && name.trim() !== "") info.name = name;
  if (typeof description === "string") info.description = description;
  if (entries != null) {
    if (typeof entries !== "object" || Array.isArray(entries)) {
      info.error = 'mod.json "entries" must be an object';
      return info;
    }
    for (const [surface, file] of Object.entries(entries)) {
      if (!(MOD_SURFACES as readonly string[]).includes(surface)) {
        info.error = `mod.json names an unknown surface "${surface}" (known: ${
          MOD_SURFACES.join(", ")
        })`;
        return info;
      }
      if (typeof file !== "string" || file === "" || file.startsWith("/") || file.includes("..")) {
        info.error = `mod.json entry "${surface}" must be a file inside the mod's folder`;
        return info;
      }
      info.entries[surface as ModSurfaceId] = new URL(file, dir).href;
    }
  }
  return info;
}
