/**
 * Resolves SteamVR tracked-device status icons (`Prop_NamedIconPathDeviceReady_String` /
 * `Prop_NamedIconPathDeviceOff_String`) to on-disk PNG paths.
 *
 * Uses `IVRResources::GetResourceFullPath` when available, with a fallback that reads
 * `openvrpaths.vrpath` (`runtime` + `external_drivers`) so icons still resolve on live hot-reloads
 * before the host OpenVR actor exposes `IVRResources`. Prefers `_2x.png` / `@2x.png` variants when
 * present on disk for crisp rendering in VR.
 */
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import { OpenVrTrackedDeviceStringReader } from "./openVrControllerTipPose.ts";

const GET_RESOURCE_FULL_PATH = {
  parameters: ["pointer", "pointer", "pointer", "u32"],
  result: "u32",
} as const;

export class OpenVrResourcesReader {
  readonly #getResourceFullPath: Deno.UnsafeFnPointer<typeof GET_RESOURCE_FULL_PATH>;
  readonly #encoder = new TextEncoder();
  readonly #decoder = new TextDecoder();

  constructor(resourcesPointer: Deno.PointerObject) {
    const table = new Deno.UnsafePointerView(resourcesPointer);
    const fn = Deno.UnsafePointer.create(table.getBigUint64(8));
    if (!fn) throw new Error("IVRResources.GetResourceFullPath is unavailable");
    this.#getResourceFullPath = new Deno.UnsafeFnPointer(
      fn as Deno.PointerObject<typeof GET_RESOURCE_FULL_PATH>,
      GET_RESOURCE_FULL_PATH,
    );
  }

  getResourceFullPath(resourceName: string, resourceTypeDirectory = ""): string | null {
    const nameBytes = this.#encoder.encode(`${resourceName}\0`);
    const dirBytes = this.#encoder.encode(`${resourceTypeDirectory}\0`);
    const buffer = new Uint8Array(1024);
    const length = Number(this.#getResourceFullPath.call(
      Deno.UnsafePointer.of(nameBytes),
      Deno.UnsafePointer.of(dirBytes),
      Deno.UnsafePointer.of(buffer),
      buffer.byteLength,
    ));
    if (length <= 1) return null;
    const end = Math.min(length - 1, buffer.length);
    const decoded = this.#decoder.decode(buffer.subarray(0, end)).replace(/\0.*$/, "");
    return decoded.length > 0 ? decoded : null;
  }
}

type OpenVrPathsConfig = {
  runtime?: string[];
  external_drivers?: string[];
};

export type OpenVrIconPathDeps = {
  fileExists?: (path: string) => boolean;
  readTextFile?: (path: string) => string;
  vrPathsFile?: () => string | null;
};

function defaultFileExists(path: string): boolean {
  try {
    return Deno.statSync(path).isFile;
  } catch {
    return false;
  }
}

function defaultVrPathsFile(): string | null {
  if (Deno.build.os === "windows") {
    const localAppData = Deno.env.get("LOCALAPPDATA");
    return localAppData ? `${localAppData}\\openvr\\openvrpaths.vrpath` : null;
  }
  const xdgConfig = Deno.env.get("XDG_CONFIG_HOME");
  if (xdgConfig) return `${xdgConfig}/openvr/openvrpaths.vrpath`;
  const home = Deno.env.get("HOME");
  return home ? `${home}/.config/openvr/openvrpaths.vrpath` : null;
}

function joinPath(base: string, rel: string): string {
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  const cleanBase = base.replace(/[\\/]+$/, "");
  const cleanRel = rel.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep);
  return `${cleanBase}${sep}${cleanRel}`;
}

function preferHiDpiPng(path: string, fileExists: (p: string) => boolean): string | null {
  if (!path.toLowerCase().endsWith(".png")) return null;
  const stem = path.slice(0, -4);
  for (const suffix of ["_2x.png", "@2x.png"]) {
    const candidate = `${stem}${suffix}`;
    if (fileExists(candidate)) return candidate;
  }
  return fileExists(path) ? path : null;
}

let cachedDriverRoots: Map<string, string[]> | null = null;

function loadDriverRoots(deps: OpenVrIconPathDeps): Map<string, string[]> {
  const readText = deps.readTextFile ?? Deno.readTextFileSync;
  const vrPathsFile = (deps.vrPathsFile ?? defaultVrPathsFile)();
  const roots = new Map<string, string[]>();
  const addRoot = (name: string, dir: string) => {
    const key = name.toLowerCase();
    const list = roots.get(key);
    if (list) list.push(dir);
    else roots.set(key, [dir]);
  };
  if (!vrPathsFile) return roots;
  let config: OpenVrPathsConfig;
  try {
    config = JSON.parse(readText(vrPathsFile)) as OpenVrPathsConfig;
  } catch {
    return roots;
  }
  for (const runtime of config.runtime ?? []) {
    addRoot("system", joinPath(runtime, "resources"));
    addRoot("__runtime__", runtime);
  }
  for (const driverDir of config.external_drivers ?? []) {
    const resourcesDir = joinPath(driverDir, "resources");
    try {
      const manifest = JSON.parse(
        readText(joinPath(driverDir, "driver.vrdrivermanifest")),
      ) as { name?: string };
      if (typeof manifest.name === "string" && manifest.name.length > 0) {
        addRoot(manifest.name, resourcesDir);
      }
    } catch {
      // Fall through to directory basename.
    }
    const base = driverDir.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1);
    if (base) addRoot(base, resourcesDir);
  }
  return roots;
}

function getDriverRoots(deps: OpenVrIconPathDeps): Map<string, string[]> {
  if (deps.readTextFile || deps.vrPathsFile) {
    return loadDriverRoots(deps);
  }
  cachedDriverRoots ??= loadDriverRoots(deps);
  return cachedDriverRoots;
}

/**
 * Resolves an OpenVR named icon string such as `{indexcontroller}/icons/left_controller_status_ready.png`
 * to an existing PNG file on disk (preferring `_2x.png` / `@2x.png` when available).
 */
export function resolveOpenVrIconPath(
  namedPath: string,
  resources?: Pick<OpenVrResourcesReader, "getResourceFullPath"> | null,
  deps: OpenVrIconPathDeps = {},
): string | null {
  const trimmed = namedPath.trim();
  if (trimmed.length === 0) return null;
  const fileExists = deps.fileExists ?? defaultFileExists;

  if (resources) {
    const full = resources.getResourceFullPath(trimmed, "");
    if (full) {
      const resolved = preferHiDpiPng(full, fileExists);
      if (resolved) return resolved;
    }
  }

  const match = /^\{([^}]+)\}[\\/](.+)$/.exec(trimmed);
  if (!match) {
    return preferHiDpiPng(trimmed, fileExists);
  }
  const driver = match[1]!.toLowerCase();
  const rel = match[2]!;
  const roots = getDriverRoots(deps);
  const candidates: string[] = [];
  for (const dir of roots.get(driver) ?? []) {
    candidates.push(joinPath(dir, rel));
  }
  for (const runtime of roots.get("__runtime__") ?? []) {
    candidates.push(
      joinPath(joinPath(joinPath(runtime, "drivers"), driver), joinPath("resources", rel)),
    );
  }
  for (const candidate of candidates) {
    const resolved = preferHiDpiPng(candidate, fileExists);
    if (resolved) return resolved;
  }
  return null;
}

export class OpenVrDeviceIconResolver {
  readonly #strings: OpenVrTrackedDeviceStringReader;
  readonly #resources: OpenVrResourcesReader | null;
  readonly #cache = new Map<string, string | null>();

  constructor(
    systemPointer: Deno.PointerObject,
    resourcesPointer?: Deno.PointerObject | null,
  ) {
    this.#strings = new OpenVrTrackedDeviceStringReader(systemPointer);
    this.#resources = resourcesPointer ? new OpenVrResourcesReader(resourcesPointer) : null;
  }

  getString(deviceIndex: number, property: OpenVR.TrackedDeviceProperty): string | null {
    return this.#strings.get(deviceIndex, property);
  }

  getIconPath(deviceIndex: number): string | null {
    const named = this.#strings.get(
      deviceIndex,
      OpenVR.TrackedDeviceProperty.Prop_NamedIconPathDeviceReady_String,
    ) ?? this.#strings.get(
      deviceIndex,
      OpenVR.TrackedDeviceProperty.Prop_NamedIconPathDeviceOff_String,
    );
    if (!named) return null;
    const cached = this.#cache.get(named);
    if (cached !== undefined) return cached;
    const resolved = resolveOpenVrIconPath(named, this.#resources);
    this.#cache.set(named, resolved);
    return resolved;
  }
}
