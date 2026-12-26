import { PostMan, actorState } from "../submodules/stageforge/mod.ts";
import * as THREE from "three";
import type { OpenXrHeadNow } from "../classes/openXrOverlaySession.ts";
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import { getPetplayLogger, initLogging } from "../classes/logging.ts";

initLogging({ actor: "hmd" });
const log = getPetplayLogger("hmd");


const state = actorState({
  name: "hmd_position_actor",
  vrSystem: null as OpenVR.IVRSystem | null,
  /** With OpenXR instead of an IVRSystem: the last head pose from `openXrRenderOwner.ts`. */
  openXrHead: null as OpenXrHeadNow | null,
  /** From `IVRSystem::GetFloatTrackedDeviceProperty(..., Prop_DisplayFrequency_Float, ...)`. */
  hmdDisplayFrequencyHz: null as number | null,
});

function readHmdDisplayFrequencyHz(vr: OpenVR.IVRSystem): number | null {
  const errBuf = new Int32Array(1);
  const pErr = Deno.UnsafePointer.of(errBuf) as
    | Deno.PointerValue<OpenVR.TrackedPropertyError>
    | null;
  if (pErr == null) {
    return null;
  }
  const hz = vr.GetFloatTrackedDeviceProperty(
    OpenVR.k_unTrackedDeviceIndex_Hmd,
    OpenVR.TrackedDeviceProperty.Prop_DisplayFrequency_Float,
    pErr,
  );
  if (errBuf[0] !== OpenVR.TrackedPropertyError.TrackedProp_Success) {
    return null;
  }
  if (!Number.isFinite(hz) || hz <= 0) {
    return null;
  }
  return hz;
}

/** An OpenXR pose older than this no longer counts: the headset or its session is gone. */
const OPENXR_STALE_MS = 250;

/** The OpenXR head as OpenVR reports one, carried on to now: it arrives once per frame. */
function openXrPose(head: OpenXrHeadNow): OpenVR.TrackedDevicePose {
  const ageMs = performance.timeOrigin + performance.now() - head.at;
  const seconds = Math.max(0, Math.min(ageMs, 50)) / 1000;
  const [vx, vy, vz] = head.velocity;
  const spin = new THREE.Vector3(...head.angularVelocity);
  const matrix = new THREE.Matrix4().fromArray(head.pose);
  const position = new THREE.Vector3().setFromMatrixPosition(matrix)
    .add(new THREE.Vector3(vx, vy, vz).multiplyScalar(seconds));
  const rate = spin.length();
  if (rate > 1e-6) {
    matrix.premultiply(
      new THREE.Matrix4().makeRotationAxis(spin.clone().divideScalar(rate), rate * seconds),
    );
  }
  matrix.setPosition(position);
  const e = matrix.elements;
  const valid = ageMs < OPENXR_STALE_MS;
  return {
    mDeviceToAbsoluteTracking: {
      m: [0, 1, 2].map((row) => [e[row]!, e[row + 4]!, e[row + 8]!, e[row + 12]!]),
    },
    vVelocity: { v: [vx, vy, vz] },
    vAngularVelocity: { v: [...head.angularVelocity] },
    eTrackingResult: valid
      ? OpenVR.TrackingResult.TrackingResult_Running_OK
      : OpenVR.TrackingResult.TrackingResult_Running_OutOfRange,
    bPoseIsValid: valid,
    bDeviceIsConnected: valid,
  } as unknown as OpenVR.TrackedDevicePose;
}

export const api = {
  __INIT__: (_payload: void) => { },
  __HEALTH__: (_payload: unknown) => {
    let poseOk = false;
    let poseConnected: boolean | null = null;
    let poseValid: boolean | null = null;
    let error: string | null = null;
    try {
      if (state.vrSystem || state.openXrHead) {
        const pose = getHMDPose();
        poseConnected = Boolean(pose.bDeviceIsConnected);
        poseValid = Boolean(pose.bPoseIsValid);
        poseOk = poseConnected && poseValid;
      }
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    return {
      initialized: state.vrSystem != null || state.openXrHead != null,
      poseOk,
      poseConnected,
      poseValid,
      hmdDisplayFrequencyHz: state.vrSystem
        ? readHmdDisplayFrequencyHz(state.vrSystem)
        : state.hmdDisplayFrequencyHz,
      error,
    };
  },
  GETHMDPOSITION: (_payload: void) => { return getHMDPose(); },
  /**
   * OpenVR `Prop_DisplayFrequency_Float` (Hz) for the HMD, or `null` if unavailable.
   * Reads live from `IVRSystem` when called.
   */
  GETHMDDISPLAYFREQUENCY: (_payload: void): number | null => {
    if (!state.vrSystem) {
      return state.hmdDisplayFrequencyHz;
    }
    const hz = readHmdDisplayFrequencyHz(state.vrSystem);
    state.hmdDisplayFrequencyHz = hz;
    return hz;
  },
  /** Every frame from `openXrRenderOwner.ts`; `head` is null while it is not tracked. */
  OPENXRHEAD: ({ head, hz }: { head: OpenXrHeadNow | null; hz: number }) => {
    if (head) state.openXrHead = head;
    state.hmdDisplayFrequencyHz = Number.isFinite(hz) ? hz : null;
  },
  INITOPENVR: (payload: bigint) => {
    const ptrn = payload;
    const systemPtr = Deno.UnsafePointer.create(ptrn);
    state.vrSystem = new OpenVR.IVRSystem(systemPtr);

    log.info("OpenVR system initialized in actor {actorId}", { actorId: state.id, pointer: ptrn });
    const hz = readHmdDisplayFrequencyHz(state.vrSystem);
    state.hmdDisplayFrequencyHz = hz;
    if (hz != null) {
      log.info("OpenVR HMD nominal display frequency: {hz} Hz", { hz: Math.round(hz) });
    } else {
      log.info("OpenVR HMD display frequency (Prop_DisplayFrequency_Float) not available");
    }
  },
} as const

new PostMan(state, api);

function getHMDPose(): OpenVR.TrackedDevicePose {
  if (!state.vrSystem) {
    return state.openXrHead
      ? openXrPose(state.openXrHead)
      : { bPoseIsValid: false, bDeviceIsConnected: false } as unknown as OpenVR.TrackedDevicePose;
  }
  const vrSystem = state.vrSystem;
  const posesSize = OpenVR.TrackedDevicePoseStruct.byteSize * OpenVR.k_unMaxTrackedDeviceCount;
  const poseArrayBuffer = new ArrayBuffer(posesSize);
  const posePtr = Deno.UnsafePointer.of(poseArrayBuffer) as Deno.PointerValue<OpenVR.TrackedDevicePose>;

  vrSystem.GetDeviceToAbsoluteTrackingPose(
  OpenVR.TrackingUniverseOrigin.TrackingUniverseStanding,
  0,
  posePtr,
  OpenVR.k_unMaxTrackedDeviceCount
  );

  const hmdIndex = OpenVR.k_unTrackedDeviceIndex_Hmd;
  const poseView = new DataView(
  poseArrayBuffer,
  hmdIndex * OpenVR.TrackedDevicePoseStruct.byteSize,
  OpenVR.TrackedDevicePoseStruct.byteSize
  );
  const hmdPose = OpenVR.TrackedDevicePoseStruct.read(poseView) as unknown as OpenVR.TrackedDevicePose;

  return hmdPose;
}
