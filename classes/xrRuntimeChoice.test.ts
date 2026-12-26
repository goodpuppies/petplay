import { assertEquals } from "@std/assert";
import { activeOpenXrRuntime, isSteamVrOpenXr } from "./openXrRuntimeManifest.ts";
import { chooseXrRuntime, type XrRuntimeFacts } from "./xrRuntimeChoice.ts";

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
