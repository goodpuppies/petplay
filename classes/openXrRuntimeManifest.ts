/** The active OpenXR runtime on Linux, found the way the OpenXR loader finds it. */
import { dirname, isAbsolute, join, resolve } from "@std/path";

export type OpenXrRuntime = {
  manifest: string;
  name: string | null;
  /** Absolute, or a bare name for the dynamic linker to find. */
  library: string;
  /** `libmonado` of a Monado-based runtime (`classes/monadoControl.ts`). */
  controlLibrary: string | null;
};

type Env = (name: string) => string | undefined;
type ReadText = (path: string) => string | null;

function readTextOrNull(path: string): string | null {
  try {
    return Deno.readTextFileSync(path);
  } catch {
    return null;
  }
}

/** Where the loader looks, in its order. */
export function openXrManifestPaths(
  env: Env = Deno.env.get,
  arch: string = Deno.build.arch,
): string[] {
  const override = env("XR_RUNTIME_JSON");
  if (override) return [override];
  const home = env("HOME");
  const config = env("XDG_CONFIG_HOME") || (home ? join(home, ".config") : null);
  const system = (env("XDG_CONFIG_DIRS") || "/etc/xdg").split(":").filter(Boolean);
  const dirs = [...new Set([...(config ? [config] : []), ...system, "/etc"])];
  return dirs.flatMap((dir) =>
    [`active_runtime.${arch}.json`, "active_runtime.json"].map((name) =>
      join(dir, "openxr", "1", name)
    )
  );
}

export function activeOpenXrRuntime(
  env: Env = Deno.env.get,
  read: ReadText = readTextOrNull,
  realPath: (path: string) => string = Deno.realPathSync,
): OpenXrRuntime | null {
  for (const manifest of openXrManifestPaths(env)) {
    const text = read(manifest);
    if (text == null) continue;
    try {
      const { runtime } = JSON.parse(text) as {
        runtime?: { name?: string; library_path?: string; MND_libmonado_path?: string };
      };
      const path = runtime?.library_path;
      if (!path) continue;
      // `active_runtime.json` is usually a symlink, and its paths are relative to the target.
      const locate = (path: string) =>
        !path.includes("/") || isAbsolute(path) ? path : resolve(dirname(realPath(manifest)), path);
      const control = runtime?.MND_libmonado_path;
      return {
        manifest,
        name: runtime?.name ?? null,
        library: locate(path),
        controlLibrary: control ? locate(control) : null,
      };
    } catch {
      // Not a manifest; the loader skips it too.
    }
  }
  return null;
}

export function isSteamVrOpenXr(runtime: OpenXrRuntime): boolean {
  return /steamvr/i.test(runtime.name ?? "") || /steamxr|\/SteamVR\//i.test(runtime.library);
}
