/**
 * Battery levels from OpenVR tracked-device properties, for `classes/environment/batteryStore.ts`.
 * Devices that do not report a battery (a tethered headset, a powered tracker) are left out, and so
 * are disconnected ones: SteamVR keeps a switched-off tracker's last battery percentage.
 */
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import type {
  BatteryReading,
  BatteryReadings,
  TrackerBatteryReading,
} from "./environment/batteryStore.ts";

export type OpenVrDeviceIconLookup = {
  getIconPath(deviceIndex: number): string | null;
  /** A string device property, used to spot Standable's virtual trackers. */
  getString?(deviceIndex: number, property: OpenVR.TrackedDeviceProperty): string | null;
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
  // Callers allow a disconnected device only for Standable's masked trackers (see
  // `readOpenVrBatteries`); a powered-off one can still report 0%.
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

  // Standable masks `IsTrackedDeviceConnected` to false on the physical trackers it drives while
  // they keep a live battery percentage, so only then are disconnected trackers listed. Without it
  // a disconnected tracker is switched off or out of range, and its percentage is stale.
  const standable = standableActive(vr, iconResolver);
  const trackers: TrackerBatteryReading[] = [];
  for (let i = 0; i < OpenVR.k_unMaxTrackedDeviceCount; i++) {
    if (
      i === OpenVR.k_unTrackedDeviceIndex_Hmd || i === controllers.left || i === controllers.right
    ) {
      continue;
    }
    if (
      vr.GetTrackedDeviceClass(i) !== OpenVR.TrackedDeviceClass.TrackedDeviceClass_GenericTracker
    ) {
      continue;
    }
    const reading = readOpenVrBattery(vr, i, !standable, iconResolver);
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

function standableActive(vr: OpenVR.IVRSystem, lookup: OpenVrDeviceIconLookup | null | undefined) {
  if (!lookup?.getString) return false;
  for (let i = 0; i < OpenVR.k_unMaxTrackedDeviceCount; i++) {
    if (!vr.IsTrackedDeviceConnected(i)) continue;
    const system = lookup.getString(i, OpenVR.TrackedDeviceProperty.Prop_TrackingSystemName_String);
    if (system?.toLowerCase().includes("standable")) return true;
  }
  return false;
}
