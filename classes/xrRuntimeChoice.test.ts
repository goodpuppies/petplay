import { assertEquals } from "@std/assert";
import { dirname, join } from "@std/path";
import {
  activeOpenXrRuntime,
  isSteamVrOpenXr,
  openXrManifestPaths,
} from "./openXrRuntimeManifest.ts";
import {
  chooseXrRuntime,
  isSteamVrDir,
  openVrRuntimeDir,
  type XrRuntimeFacts,
} from "./xrRuntimeChoice.ts";

const steamVr: XrRuntimeFacts = {
  args: [],
  os: "linux",
  openVrRuntime: "/steam/SteamVR",
  openVrIsSteamVr: true,
  steamVrRunning: false,
  openXrServerRunning: false,
  openXrRuntime: null,
};
const xrizer = { ...steamVr, openVrRuntime: "/opt/xrizer", openVrIsSteamVr: false };
const pick = (facts: XrRuntimeFacts) => chooseXrRuntime(facts).runtime;

Deno.test("SteamVR stays the default where it is installed", () => {
  assertEquals(pick(steamVr), "steamvr");
  assertEquals(pick({ ...steamVr, openXrRuntime: "WiVRn" }), "steamvr");
  assertEquals(pick({ ...steamVr, openVrRuntime: null, openVrIsSteamVr: false }), "steamvr");
  assertEquals(pick({ ...xrizer, os: "windows" }), "steamvr");
});

Deno.test("OpenXR is used where OpenVR has no overlays (issue 15)", () => {
  assertEquals(pick(xrizer), "openxr");
  assertEquals(pick({ ...xrizer, steamVrRunning: true }), "openxr");
  assertEquals(
    pick({ ...steamVr, openVrRuntime: null, openVrIsSteamVr: false, openXrRuntime: "WiVRn" }),
    "openxr",
  );
});

/** What PetPlay finds and picks with one registered OpenVR runtime that has `files` in `bin`. */
function pickInstalled(arch: string, files: string[]) {
  const root = Deno.makeTempDirSync();
  try {
    const runtime = join(root, "runtime");
    const paths = join(root, "config", "openvr", "openvrpaths.vrpath");
    for (const path of [paths, ...files.map((file) => join(runtime, "bin", file))]) {
      Deno.mkdirSync(dirname(path), { recursive: true });
      Deno.writeTextFileSync(path, "");
    }
    Deno.writeTextFileSync(paths, JSON.stringify({ runtime: [join(root, "gone"), runtime] }));
    const find = (env: Record<string, string>) => openVrRuntimeDir(arch, (name) => env[name]);
    const found = find({ XDG_CONFIG_HOME: join(root, "config") });
    assertEquals(find({ VR_OVERRIDE: runtime, HOME: root }), found, "VR_OVERRIDE");
    const openVrIsSteamVr = found != null && isSteamVrDir(found);
    return {
      found: found === runtime,
      openVrIsSteamVr,
      runtime: pick({ ...steamVr, openVrRuntime: found, openVrIsSteamVr }),
    };
  } finally {
    Deno.removeSync(root, { recursive: true });
  }
}

Deno.test("SteamVR is recognized on Steam Frame (ARM64) and on x86-64", () => {
  const steamVrFound = { found: true, openVrIsSteamVr: true, runtime: "steamvr" } as const;
  const frame = ["linuxarm64/vrclient.so", "linuxarm64/vrserver"];
  assertEquals(pickInstalled("aarch64", frame), steamVrFound);
  // Steam Frame also has the x86-64 client, without a server, for emulated games.
  assertEquals(pickInstalled("aarch64", [...frame, "linux64/vrclient.so"]), steamVrFound);
  assertEquals(pickInstalled("x86_64", [...frame, "linux64/vrclient.so"]), steamVrFound);
  assertEquals(pickInstalled("x86_64", ["linux64/vrclient.so", "linux64/vrserver"]), steamVrFound);
});

Deno.test("a stand-in for SteamVR has no server on either architecture", () => {
  const standIn = { found: true, openVrIsSteamVr: false, runtime: "openxr" } as const;
  const both = ["linux64/vrclient.so", "linuxarm64/vrclient.so"];
  assertEquals(pickInstalled("x86_64", ["linux64/vrclient.so"]), standIn);
  assertEquals(pickInstalled("aarch64", ["linuxarm64/vrclient.so"]), standIn);
  assertEquals(pickInstalled("x86_64", both), standIn);
  assertEquals(pickInstalled("aarch64", both), standIn);
});

Deno.test("a runtime without a client for this architecture is not usable", () => {
  assertEquals(pickInstalled("aarch64", ["linux64/vrclient.so"]).found, false);
  assertEquals(pickInstalled("x86_64", ["linuxarm64/vrclient.so"]).found, false);
});

Deno.test("the OpenXR manifest for this architecture comes before the general one", () => {
  const env = (name: string) => name === "HOME" ? "/home/u" : undefined;
  for (const arch of ["aarch64", "x86_64"]) {
    assertEquals(openXrManifestPaths(env, arch).slice(0, 2), [
      `/home/u/.config/openxr/1/active_runtime.${arch}.json`,
      "/home/u/.config/openxr/1/active_runtime.json",
    ]);
  }
});

Deno.test("with both installed, the one that runs is used", () => {
  const wivrn = { ...steamVr, openXrServerRunning: true, openXrRuntime: "WiVRn" };
  assertEquals(pick(wivrn), "openxr");
  assertEquals(pick({ ...wivrn, steamVrRunning: true }), "steamvr");
  assertEquals(pick({ ...wivrn, openXrRuntime: null }), "steamvr", "idle, no headset connected");
});

Deno.test("flags decide before anything found on the machine", () => {
  assertEquals(pick({ ...steamVr, steamVrRunning: true, args: ["--openxr"] }), "openxr");
  assertEquals(pick({ ...xrizer, args: ["--steamvr"] }), "steamvr");
  assertEquals(pick({ ...xrizer, args: ["--openxr=0"] }), "steamvr");
  assertEquals(pick({ ...xrizer, args: ["--openvr-attach-only"] }), "steamvr");
});

Deno.test("the active OpenXR runtime is the loader's: user first, library beside the real file", () => {
  const files: Record<string, string> = {
    "/home/u/.config/openxr/1/active_runtime.json": JSON.stringify({
      runtime: { name: "WiVRn", library_path: "../../../lib/wivrn/libopenxr_wivrn.so", MND_libmonado_path: "../../../lib/wivrn/libmonado_wivrn.so" },
    }),
    "/etc/xdg/openxr/1/active_runtime.json": JSON.stringify({
      runtime: { library_path: "/steam/SteamVR/bin/linux64/vrclient.so" },
    }),
  };
  const read = (path: string) => files[path] ?? null;
  const real = (path: string) =>
    path.startsWith("/home/u/") ? "/usr/share/openxr/1/openxr_wivrn.json" : path;
  const user = activeOpenXrRuntime((name) => name === "HOME" ? "/home/u" : undefined, read, real)!;
  assertEquals(user.library, "/usr/lib/wivrn/libopenxr_wivrn.so");
  assertEquals(user.controlLibrary, "/usr/lib/wivrn/libmonado_wivrn.so");
  assertEquals(isSteamVrOpenXr(user), false);
  const system = activeOpenXrRuntime(() => undefined, read, real)!;
  assertEquals(system.controlLibrary, null);
  assertEquals(isSteamVrOpenXr(system), true);
  // An override that cannot be read is not replaced by another runtime.
  assertEquals(
    activeOpenXrRuntime((name) => name === "XR_RUNTIME_JSON" ? "/none.json" : "/home/u", read, real),
    null,
  );
});
