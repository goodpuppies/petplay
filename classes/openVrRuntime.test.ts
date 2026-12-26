import { assertEquals } from "@std/assert";
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import { classifyOpenVrEvent, isPlayspaceEventReason } from "./openVrRuntime.ts";

Deno.test("classifyOpenVrEvent detects SteamLink/HMD reconnect and IPD changes without false positives on controllers", () => {
  // Runtime exit events
  assertEquals(
    classifyOpenVrEvent(OpenVR.EventType.VREvent_Quit, 0)?.kind,
    "exit",
  );

  // HMD reactivation / display reconnect / standby exit / universe change -> rebuild overlay
  assertEquals(
    classifyOpenVrEvent(OpenVR.EventType.VREvent_TrackedDeviceActivated, 0)?.kind,
    "rebuild-overlay",
  );
  assertEquals(
    classifyOpenVrEvent(OpenVR.EventType.VREvent_Compositor_DisplayReconnected, 0)?.kind,
    "rebuild-overlay",
  );
  assertEquals(
    classifyOpenVrEvent(OpenVR.EventType.VREvent_LeaveStandbyMode, 0)?.kind,
    "rebuild-overlay",
  );
  assertEquals(
    classifyOpenVrEvent(OpenVR.EventType.VREvent_ChaperoneUniverseHasChanged, 0)?.kind,
    "rebuild-overlay",
  );

  // Controller activation (device index != 0) must NOT rebuild the overlay
  assertEquals(
    classifyOpenVrEvent(OpenVR.EventType.VREvent_TrackedDeviceActivated, 3),
    null,
  );
  assertEquals(
    classifyOpenVrEvent(OpenVR.EventType.VREvent_TrackedDeviceUpdated, 3),
    null,
  );

  // IPD change and HMD update -> refresh eye geometry
  assertEquals(
    classifyOpenVrEvent(OpenVR.EventType.VREvent_IpdChanged, 0)?.kind,
    "refresh-eye-geometry",
  );
  assertEquals(
    classifyOpenVrEvent(OpenVR.EventType.VREvent_TrackedDeviceUpdated, 0)?.kind,
    "refresh-eye-geometry",
  );

  // SteamVR section settings (e.g. the resolution slider) -> re-read the recommended size
  assertEquals(
    classifyOpenVrEvent(OpenVR.EventType.VREvent_SteamVRSectionSettingChanged, 0)?.kind,
    "refresh-eye-geometry",
  );
});

Deno.test("playspace events are told apart from headset events", () => {
  assertEquals(isPlayspaceEventReason("VREvent_ChaperoneUniverseHasChanged"), true);
  assertEquals(isPlayspaceEventReason("VREvent_StandingZeroPoseReset"), true);
  assertEquals(isPlayspaceEventReason("VREvent_LeaveStandbyMode"), false);
  assertEquals(isPlayspaceEventReason("VREvent_TrackedDeviceActivated(HMD)"), false);
  assertEquals(isPlayspaceEventReason("HMD connection restored"), false);
});

Deno.test("an explicit launch starts the runtime; recovery probes never launch a stopped SteamVR", async () => {
  const { initializeOpenVrClient } = await import("./openVrRuntime.ts");
  const calls: string[] = [];
  const initialize = (type: OpenVR.ApplicationType) => {
    calls.push(OpenVR.ApplicationType[type]);
    return OpenVR.InitError.VRInitError_None;
  };
  initializeOpenVrClient(true, initialize, () => {
    calls.push("shutdown");
  });
  assertEquals(calls, ["VRApplication_Overlay"]);
  calls.length = 0;
  initializeOpenVrClient(false, initialize, () => {
    calls.push("shutdown");
  });
  assertEquals(calls, ["VRApplication_Background", "shutdown", "VRApplication_Overlay"]);
  calls.length = 0;
  let error: unknown;
  try {
    initializeOpenVrClient(false, (type) => {
      calls.push(OpenVR.ApplicationType[type]);
      return OpenVR.InitError.VRInitError_Init_NoServerForBackgroundApp;
    }, () => {
      calls.push("shutdown");
    });
  } catch (caught) {
    error = caught;
  }
  assertEquals((error as Error).message, "SteamVR is not running");
  assertEquals(calls, ["VRApplication_Background"]);
});
