import { assertEquals } from "@std/assert";
import { resolveOpenVrIconPath } from "./openVrDeviceIcons.ts";

Deno.test("resolveOpenVrIconPath: prefers _2x.png / @2x.png over 1x when IVRResources resolves a path", () => {
  const files = new Set([
    "/steamvr/drivers/indexcontroller/resources/icons/left_controller_status_ready.png",
    "/steamvr/drivers/indexcontroller/resources/icons/left_controller_status_ready_2x.png",
    "/drivers/beyond/resources/icons/headset_status_ready.png",
    "/drivers/beyond/resources/icons/headset_status_ready@2x.png",
    "/steamvr/drivers/htc/resources/icons/tracker_status_ready.png",
  ]);
  const resources = {
    getResourceFullPath(name: string) {
      if (name === "{indexcontroller}/icons/left_controller_status_ready.png") {
        return "/steamvr/drivers/indexcontroller/resources/icons/left_controller_status_ready.png";
      }
      if (name === "{bigscreenbeyond}/icons/headset_status_ready.png") {
        return "/drivers/beyond/resources/icons/headset_status_ready.png";
      }
      if (name === "{htc}/icons/tracker_status_ready.png") {
        return "/steamvr/drivers/htc/resources/icons/tracker_status_ready.png";
      }
      return null;
    },
  };
  const deps = { fileExists: (p: string) => files.has(p) };

  assertEquals(
    resolveOpenVrIconPath("{indexcontroller}/icons/left_controller_status_ready.png", resources, deps),
    "/steamvr/drivers/indexcontroller/resources/icons/left_controller_status_ready_2x.png",
  );
  assertEquals(
    resolveOpenVrIconPath("{bigscreenbeyond}/icons/headset_status_ready.png", resources, deps),
    "/drivers/beyond/resources/icons/headset_status_ready@2x.png",
  );
  assertEquals(
    resolveOpenVrIconPath("{htc}/icons/tracker_status_ready.png", resources, deps),
    "/steamvr/drivers/htc/resources/icons/tracker_status_ready.png",
  );
});

Deno.test("resolveOpenVrIconPath: falls back to openvrpaths.vrpath for runtime and external drivers", () => {
  const files = new Map<string, string>([
    [
      "/home/u/.config/openvr/openvrpaths.vrpath",
      JSON.stringify({
        runtime: ["/steamvr"],
        external_drivers: ["/ext/Bigscreen Beyond Driver"],
      }),
    ],
    [
      "/ext/Bigscreen Beyond Driver/driver.vrdrivermanifest",
      JSON.stringify({ name: "bigscreenbeyond" }),
    ],
  ]);
  const existing = new Set([
    "/steamvr/drivers/indexcontroller/resources/icons/right_controller_status_ready_2x.png",
    "/ext/Bigscreen Beyond Driver/resources/icons/headset_status_ready@2x.png",
    "/steamvr/resources/icons/tracker_status_ready.png",
  ]);
  const deps = {
    vrPathsFile: () => "/home/u/.config/openvr/openvrpaths.vrpath",
    readTextFile: (p: string) => {
      const text = files.get(p);
      if (text == null) throw new Error(`missing ${p}`);
      return text;
    },
    fileExists: (p: string) => existing.has(p),
  };

  assertEquals(
    resolveOpenVrIconPath("{indexcontroller}/icons/right_controller_status_ready.png", null, deps),
    "/steamvr/drivers/indexcontroller/resources/icons/right_controller_status_ready_2x.png",
  );
  assertEquals(
    resolveOpenVrIconPath("{bigscreenbeyond}/icons/headset_status_ready.png", null, deps),
    "/ext/Bigscreen Beyond Driver/resources/icons/headset_status_ready@2x.png",
  );
  assertEquals(
    resolveOpenVrIconPath("{system}/icons/tracker_status_ready.png", null, deps),
    "/steamvr/resources/icons/tracker_status_ready.png",
  );
  assertEquals(
    resolveOpenVrIconPath("{unknown}/icons/missing.png", null, deps),
    null,
  );
});
