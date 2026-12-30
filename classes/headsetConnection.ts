/**
 * Whether the headset streams wirelessly (Quest over Steam Link or ALVR, WiVRn) or is wired to
 * SteamVR tracking, for scene code in the webxr worker. The webxr actor polls it, since the headset
 * can change while SteamVR runs.
 */
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import { activeOpenXrRuntime } from "./openXrRuntimeManifest.ts";
import type { OpenVrDeviceIconLookup } from "./openVrBattery.ts";
import { usesOpenXr } from "./xrRuntime.ts";

let wireless: boolean | null = null;
const error = new Int32Array(1);
const errorPointer = Deno.UnsafePointer.of(error) as Deno.PointerValue<OpenVR.TrackedPropertyError>;

/**
 * A lighthouse headset with a wireless adapter counts as wired: it has no boundary of its own,
 * unlike the standalone headsets.
 */
export function isWirelessHeadset(
  props: { trackingSystem: string | null; deviceIsWireless: boolean },
): boolean {
  return props.deviceIsWireless && props.trackingSystem?.toLowerCase() !== "lighthouse";
}

/** False until a headset has been read. */
export function headsetIsWireless(): boolean {
  // WiVRn only streams to standalone headsets; the other OpenXR runtime, Monado, drives wired ones.
  if (usesOpenXr()) wireless ??= /wivrn/i.test(activeOpenXrRuntime()?.name ?? "");
  return wireless ?? false;
}

export function pollHeadsetConnection(
  system: OpenVR.IVRSystem,
  lookup: OpenVrDeviceIconLookup | null,
): void {
  const hmd = OpenVR.k_unTrackedDeviceIndex_Hmd;
  const P = OpenVR.TrackedDeviceProperty;
  const deviceIsWireless = system.GetBoolTrackedDeviceProperty(
    hmd,
    P.Prop_DeviceIsWireless_Bool,
    errorPointer,
  );
  const known = error[0] === OpenVR.TrackedPropertyError.TrackedProp_Success;
  const trackingSystem = lookup?.getString?.(hmd, P.Prop_TrackingSystemName_String) ?? null;
  // No headset to read, as while Steam Link reconnects: keep the last answer.
  if (trackingSystem == null) return;
  wireless = isWirelessHeadset({ trackingSystem, deviceIsWireless: known && deviceIsWireless });
}
