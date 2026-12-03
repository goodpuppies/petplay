/**
 * Battery levels from OpenVR tracked-device properties, for `classes/environment/batteryStore.ts`.
 * Devices that do not report a battery (a tethered headset, a powered tracker) are left out.
 */
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import type {
  BatteryReading,
  BatteryReadings,
  TrackerBatteryReading,
} from "./environment/batteryStore.ts";

export type OpenVrDeviceIconLookup = {
  getIconPath(deviceIndex: number): string | null;
};

export function readOpenVrBattery(
  vr: OpenVR.IVRSystem,
  index: number | null | undefined,
  requireConnected = true,
  iconResolver?: OpenVrDeviceIconLookup | null,
): BatteryReading | null {
  if (index == null || index === OpenVR.k_unTrackedDeviceIndexInvalid) return null;
  const connected = vr.IsTrackedDeviceConnected(index);
  if (requireConnected && !connected) return null;
  const errBuf = new Int32Array(1);
  const pErr = Deno.UnsafePointer.of(errBuf) as Deno.PointerValue<OpenVR.TrackedPropertyError>;
  const ok = () => errBuf[0] === OpenVR.TrackedPropertyError.TrackedProp_Success;

  const provides = vr.GetBoolTrackedDeviceProperty(
    index,
    OpenVR.TrackedDeviceProperty.Prop_DeviceProvidesBatteryStatus_Bool,
    pErr,
  );
  if (!ok() || !provides) return null;
  const fraction = vr.GetFloatTrackedDeviceProperty(
    index,
    OpenVR.TrackedDeviceProperty.Prop_DeviceBatteryPercentage_Float,
    pErr,
  );
  if (!ok() || !Number.isFinite(fraction)) return null;
  // Standable masks `IsTrackedDeviceConnected` to false on physical trackers while keeping their
  // live battery percentage; require > 0% when disconnected to avoid showing powered-off stubs.
  if (!connected && fraction <= 0) return null;
  const charging = vr.GetBoolTrackedDeviceProperty(
    index,
    OpenVR.TrackedDeviceProperty.Prop_DeviceIsCharging_Bool,
    pErr,
  );
  const iconPath = iconResolver?.getIconPath(index) ?? undefined;
  return {
    // OpenVR reports 0..1.
    percent: Math.max(0, Math.min(100, fraction * 100)),
    charging: ok() && charging,
    ...(iconPath ? { iconPath } : {}),
  };
}

export function readOpenVrBatteries(
  vr: OpenVR.IVRSystem,
  controllers: { left: number | null | undefined; right: number | null | undefined },
  iconResolver?: OpenVrDeviceIconLookup | null,
): BatteryReadings {
  const out: BatteryReadings = {};
  const hmd = readOpenVrBattery(vr, OpenVR.k_unTrackedDeviceIndex_Hmd, true, iconResolver);
  const left = readOpenVrBattery(vr, controllers.left, true, iconResolver);
  const right = readOpenVrBattery(vr, controllers.right, true, iconResolver);
  if (hmd) out.hmd = hmd;
  if (left) out.left = left;
  if (right) out.right = right;

  const trackers: TrackerBatteryReading[] = [];
  for (let i = 0; i < OpenVR.k_unMaxTrackedDeviceCount; i++) {
    if (i === OpenVR.k_unTrackedDeviceIndex_Hmd || i === controllers.left || i === controllers.right) {
      continue;
    }
    if (vr.GetTrackedDeviceClass(i) !== OpenVR.TrackedDeviceClass.TrackedDeviceClass_GenericTracker) {
      continue;
    }
    const reading = readOpenVrBattery(vr, i, false, iconResolver);
    if (!reading) continue;
    trackers.push({
      id: `tracker-${i}`,
      label: `Tracker ${trackers.length + 1}`,
      ...reading,
    });
  }
  if (trackers.length > 0) out.trackers = trackers;
  return out;
}
