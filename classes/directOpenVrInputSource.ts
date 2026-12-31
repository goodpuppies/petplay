/**
 * Single source of truth for app-wide OpenVR input (HMD, controller poses, and
 * eventually button / analog state). Populated from the same
 * `OpenVrOverlayFramePacer` cycle that drives the smooth Raylib debug-cube
 * rendering path, so consumers can share that prediction horizon instead of
 * each computing their own (which is the current source of jitter in the
 * IVRInput / iwer → r3f path).
 *
 * Design notes:
 * - All per-frame updates are **allocation-free**. Pose components are copied
 *   into preallocated `Float32Array` buffers; the snapshot object itself is
 *   stable (same object identity across frames) and its inner hand/hmd objects
 *   are either stable or `null`.
 * - `Float32Array` fields on the returned snapshot are **shared mutating
 *   buffers**. Consumers that need stable copies must `slice()` themselves.
 * - Buttons are read directly from OpenVR IVRInput using the action manifest
 *   when {@link initialize} is called. {@link updateActionState} must be
 *   invoked each frame before consumers read the snapshot.
 */

import { getExternalRayFocus } from "./environment/externalRayFocus.ts";
import { gameInputBlocking } from "./environment/gameInputBlocking.ts";
import type { OpenVrHmdEmulationPose } from "./openVrOverlayFramePacing.ts";
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import { P } from "../submodules/OpenVR_TS_Bindings_Deno/pointers.ts";
import { createStruct } from "../submodules/OpenVR_TS_Bindings_Deno/utils.ts";
import { getSetting } from "./settings.ts";
import { playspaceFrame } from "./playspaceFrame.ts";
import {
  computePinchStrengthFromJoints,
  convertOpenVrSkeletonToWebXrJoints,
  DEFAULT_WEBXR_HAND_JOINT_RADII,
  isHandTrackingControllerType,
  OPENVR_BONE_TRANSFORM_BYTES,
  OPENVR_SKELETON_BONE_COUNT,
  setLatestHandRawMatrix,
  WEBXR_HAND_JOINT_COUNT,
} from "./openVrHandSkeleton.ts";

/** Release band below the grab threshold to prevent chatter while holding a squeeze. */
const GRAB_HYSTERESIS = 0.10;
/** Wait briefly after a controller device switch to let SteamVR rebind on its own first. */
const ORIGIN_VERIFY_AFTER_SWITCH_MS = 250;
/** Periodic watchdog interval to detect SteamVR leaving IVRInput bound to a stale device. */
const ORIGIN_VERIFY_INTERVAL_MS = 1000;
/** Minimum gap between `SetActionManifestPath` rebind calls. */
const MANIFEST_REBIND_COOLDOWN_MS = 2000;
/** Cap rebind retries per active controller-index pair so an unbound device never loops. */
const MAX_MANIFEST_REBIND_ATTEMPTS_PER_PAIR = 2;
/**
 * How long a tracked controller's actions may stay inactive, with SteamVR reporting input as
 * available to us, before that counts as stuck (seen after Quest headset standby: clicks dead
 * until the SteamVR dashboard was opened and closed).
 */
const STUCK_INACTIVE_REBIND_AFTER_MS = 3000;

export type HandActionOriginState = {
  expectedDeviceIndex: number;
  actionActive: boolean;
  originDeviceIndex: number | null;
};

/**
 * Returns a human-readable mismatch description when SteamVR's `IVRInput` has left an
 * active hand role bound to a different (typically disconnected hand-tracking) device or
 * inactive while a physical controller is active for that hand.
 */
export function describeStaleActionOriginMismatch(
  left: HandActionOriginState,
  right: HandActionOriginState,
  invalidIndex: number,
  options?: { allowInactiveMismatch?: boolean },
): string | null {
  const allowInactive = options?.allowInactiveMismatch ?? true;
  const parts: string[] = [];
  const check = (label: "left" | "right", hand: HandActionOriginState) => {
    if (hand.expectedDeviceIndex === invalidIndex) return;
    if (!hand.actionActive) {
      if (allowInactive) {
        parts.push(`${label} expected=${hand.expectedDeviceIndex} active=false`);
      }
    } else if (
      hand.originDeviceIndex != null &&
      hand.originDeviceIndex !== invalidIndex &&
      hand.originDeviceIndex !== hand.expectedDeviceIndex
    ) {
      parts.push(`${label} expected=${hand.expectedDeviceIndex} origin=${hand.originDeviceIndex}`);
    }
  };
  check("left", left);
  check("right", right);
  return parts.length > 0 ? parts.join(", ") : null;
}

/** Evaluates an analog grip force (0..1) against `threshold` with hysteresis. */
export function applyGrabThreshold(force: number, wasHeld: boolean, threshold: number): boolean {
  if (!Number.isFinite(force)) return false;
  const clamped = Math.min(0.95, Math.max(0.05, threshold));
  if (wasHeld) {
    return force >= Math.max(0.02, clamped - GRAB_HYSTERESIS);
  }
  return force >= clamped;
}

function writeMatrix34RotationToQuat(
  m: [
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number],
  ],
  out: Float32Array,
): void {
  const m00 = m[0][0], m01 = m[0][1], m02 = m[0][2];
  const m10 = m[1][0], m11 = m[1][1], m12 = m[1][2];
  const m20 = m[2][0], m21 = m[2][1], m22 = m[2][2];
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2;
    out[0] = (m21 - m12) / s;
    out[1] = (m02 - m20) / s;
    out[2] = (m10 - m01) / s;
    out[3] = 0.25 * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2;
    out[0] = 0.25 * s;
    out[1] = (m01 + m10) / s;
    out[2] = (m02 + m20) / s;
    out[3] = (m21 - m12) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2;
    out[0] = (m01 + m10) / s;
    out[1] = 0.25 * s;
    out[2] = (m12 + m21) / s;
    out[3] = (m02 - m20) / s;
  } else {
    const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2;
    out[0] = (m02 + m20) / s;
    out[1] = (m12 + m21) / s;
    out[2] = 0.25 * s;
    out[3] = (m10 - m01) / s;
  }
}
import { tempFile } from "./utils.ts";
import { featureEnabled } from "./featureFlags.ts";
import { type HapticPulse, type HapticSink, setHapticSink } from "./environment/haptics.ts";
import type { OpenXrInput } from "./openXrOverlaySession.ts";

export type DirectOpenVrHmdPose = {
  /** Column-major 4x4 world-from-HMD matrix. */
  matrix: Float32Array;
  /** XYZ world position. */
  position: Float32Array;
  /** XYZW world-orientation quaternion. */
  quaternion: Float32Array;
};

export type DirectOpenVrControllerPose = {
  /** XYZ world-space position (meters). */
  position: Float32Array;
  /** XYZW world-orientation quaternion. */
  quaternion: Float32Array;
  /** Trigger button state (0-1). */
  trigger: number;
  /** Grab/squeeze button state (0-1). */
  grab: number;
  /** How hard the grip is squeezed (0-1); null where the controller has only a button. */
  grabForce: number | null;
  joystick: Float32Array;
};

export type DirectOpenVrHandState = {
  /** Column-major 4x4 world matrices for all 25 WebXR `XRHandJoint`s (length 400). */
  jointMatrices: Float32Array;
  /** Per-joint radii in metres (length 25). */
  jointRadii: Float32Array;
  /** Aim / target-ray world position (metres). */
  targetRayPosition: Float32Array;
  /** Aim / target-ray world quaternion (x, y, z, w). */
  targetRayQuaternion: Float32Array;
  /** Analog pinch strength `[0, 1]`. */
  pinch: number;
  /** Grab/squeeze state `[0, 1]`. */
  grab: number;
  /** OpenVR `EVRSkeletalTrackingLevel` (0 = estimated, 1 = partial, 2 = full). */
  trackingLevel: number;
};

export type DirectOpenVrInputSnapshot = {
  hmd: DirectOpenVrHmdPose | null;
  controllers: {
    left: DirectOpenVrControllerPose | null;
    right: DirectOpenVrControllerPose | null;
  };
  hands: {
    left: DirectOpenVrHandState | null;
    right: DirectOpenVrHandState | null;
  };
};

export class DirectOpenVrInputSource {
  private readonly hmdBuffers = {
    matrix: new Float32Array(16),
    position: new Float32Array(3),
    quaternion: new Float32Array(4),
  };
  private readonly leftBuffers = {
    position: new Float32Array(3),
    quaternion: new Float32Array(4),
    trigger: new Float32Array(1),
    grab: new Float32Array(1),
    joystick: new Float32Array(2),
  };
  private readonly rightBuffers = {
    position: new Float32Array(3),
    quaternion: new Float32Array(4),
    trigger: new Float32Array(1),
    grab: new Float32Array(1),
    joystick: new Float32Array(2),
  };

  private readonly hmdView: DirectOpenVrHmdPose = {
    matrix: this.hmdBuffers.matrix,
    position: this.hmdBuffers.position,
    quaternion: this.hmdBuffers.quaternion,
  };
  private readonly leftView: DirectOpenVrControllerPose = {
    position: this.leftBuffers.position,
    quaternion: this.leftBuffers.quaternion,
    trigger: this.leftBuffers.trigger[0],
    grab: this.leftBuffers.grab[0],
    grabForce: null,
    joystick: this.leftBuffers.joystick,
  };
  private readonly rightView: DirectOpenVrControllerPose = {
    position: this.rightBuffers.position,
    quaternion: this.rightBuffers.quaternion,
    trigger: this.rightBuffers.trigger[0],
    grab: this.rightBuffers.grab[0],
    grabForce: null,
    joystick: this.rightBuffers.joystick,
  };

  private hmdValid = false;
  private leftValid = false;
  private rightValid = false;
  private leftRawValid = false;
  private rightRawValid = false;
  private readonly leftRawMatrix = new Float32Array(16);
  private readonly rightRawMatrix = new Float32Array(16);
  private leftControllerType: string | null = null;
  private rightControllerType: string | null = null;
  private leftHandValid = false;
  private rightHandValid = false;
  private predictedSecondsToPhotons = 0;

  private readonly leftHandView: DirectOpenVrHandState = {
    jointMatrices: new Float32Array(WEBXR_HAND_JOINT_COUNT * 16),
    jointRadii: new Float32Array(DEFAULT_WEBXR_HAND_JOINT_RADII),
    targetRayPosition: new Float32Array(3),
    targetRayQuaternion: new Float32Array([0, 0, 0, 1]),
    pinch: 0,
    grab: 0,
    trackingLevel: 0,
  };
  private readonly rightHandView: DirectOpenVrHandState = {
    jointMatrices: new Float32Array(WEBXR_HAND_JOINT_COUNT * 16),
    jointRadii: new Float32Array(DEFAULT_WEBXR_HAND_JOINT_RADII),
    targetRayPosition: new Float32Array(3),
    targetRayQuaternion: new Float32Array([0, 0, 0, 1]),
    pinch: 0,
    grab: 0,
    trackingLevel: 0,
  };

  private skeletonLeftHandle = OpenVR.k_ulInvalidActionHandle;
  private skeletonRightHandle = OpenVR.k_ulInvalidActionHandle;
  private tipPoseLeftHandle = OpenVR.k_ulInvalidActionHandle;
  private tipPoseRightHandle = OpenVR.k_ulInvalidActionHandle;
  private pinchValueLeftHandle = OpenVR.k_ulInvalidActionHandle;
  private pinchValueRightHandle = OpenVR.k_ulInvalidActionHandle;

  private readonly skeletalDataLeft = createStruct<OpenVR.InputSkeletalActionData>(
    null,
    OpenVR.InputSkeletalActionDataStruct,
  );
  private readonly skeletalDataRight = createStruct<OpenVR.InputSkeletalActionData>(
    null,
    OpenVR.InputSkeletalActionDataStruct,
  );
  private readonly boneBufferLeft = new ArrayBuffer(
    OPENVR_SKELETON_BONE_COUNT * OPENVR_BONE_TRANSFORM_BYTES,
  );
  private readonly boneViewLeft = new DataView(this.boneBufferLeft);
  private readonly boneBufferRight = new ArrayBuffer(
    OPENVR_SKELETON_BONE_COUNT * OPENVR_BONE_TRANSFORM_BYTES,
  );
  private readonly boneViewRight = new DataView(this.boneBufferRight);
  private readonly trackingLevelBuf = new Int32Array(1);
  private readonly tipPoseLeft = createStruct<OpenVR.InputPoseActionData>(
    null,
    OpenVR.InputPoseActionDataStruct,
  );
  private readonly tipPoseRight = createStruct<OpenVR.InputPoseActionData>(
    null,
    OpenVR.InputPoseActionDataStruct,
  );
  private readonly pinchValueLeft = createStruct<OpenVR.InputAnalogActionData>(
    null,
    OpenVR.InputAnalogActionDataStruct,
  );
  private readonly pinchValueRight = createStruct<OpenVR.InputAnalogActionData>(
    null,
    OpenVR.InputAnalogActionDataStruct,
  );

  private vrInput: OpenVR.IVRInput | null = null;
  private inputReady = false;
  private externalHaptics: HapticSink | null = null;
  private manifestPath: string | null = null;
  private expectedLeftDeviceIndex = OpenVR.k_unTrackedDeviceIndexInvalid;
  private expectedRightDeviceIndex = OpenVR.k_unTrackedDeviceIndexInvalid;
  private nextOriginVerifyAt = 0;
  private lastManifestRebindAt = 0;
  private rebindAttemptsForPair = 0;
  /** True once IVRInput reported matching active origins for the current expected device pair. */
  private hasVerifiedOriginForPair = false;
  /**
   * `IVRSystem::IsInputAvailable`: false while another process (the SteamVR dashboard, an
   * input-capturing overlay) has input focus, when our actions are inactive by design.
   */
  private inputAvailable: (() => boolean) | null = null;
  /** When a verified pair's actions went inactive while input stayed available; 0 = not. */
  private stuckInactiveSince = 0;
  /** One rebind per stuck episode; re-armed once the actions come back. */
  private stuckRebindDone = false;
  private readonly originInfo = createStruct<OpenVR.InputOriginInfo>(
    null,
    OpenVR.InputOriginInfoStruct,
  );
  private readonly rightClickModifier = { left: false, right: false };
  /** Right A clicked: VRChat's jump. */
  private jumpPressed = false;
  private readonly middleClickModifier = { left: false, right: false };
  private spaceDragHeld = false;

  private grabLeftHandle = OpenVR.k_ulInvalidActionHandle;
  private grabRightHandle = OpenVR.k_ulInvalidActionHandle;
  private grabForceLeftHandle = OpenVR.k_ulInvalidActionHandle;
  private grabForceRightHandle = OpenVR.k_ulInvalidActionHandle;
  private grabForceLeftHeld = false;
  private grabForceRightHeld = false;
  private triggerLeftHandle = OpenVR.k_ulInvalidActionHandle;
  private triggerRightHandle = OpenVR.k_ulInvalidActionHandle;
  private joystickLeftHandle = OpenVR.k_ulInvalidActionHandle;
  private joystickRightHandle = OpenVR.k_ulInvalidActionHandle;
  private rightClickModifierHandle = OpenVR.k_ulInvalidActionHandle;
  private jumpHandle = OpenVR.k_ulInvalidActionHandle;
  private middleClickModifierHandle = OpenVR.k_ulInvalidActionHandle;
  private spaceDragHandle = OpenVR.k_ulInvalidActionHandle;
  private hapticHandle = OpenVR.k_ulInvalidActionHandle;
  private actionSetHandle = OpenVR.k_ulInvalidActionSetHandle;
  private leftHandPathHandle = OpenVR.k_ulInvalidInputValueHandle;
  private rightHandPathHandle = OpenVR.k_ulInvalidInputValueHandle;

  private readonly grabLeft = createStruct<OpenVR.InputDigitalActionData>(
    null,
    OpenVR.InputDigitalActionDataStruct,
  );
  private readonly grabRight = createStruct<OpenVR.InputDigitalActionData>(
    null,
    OpenVR.InputDigitalActionDataStruct,
  );
  private readonly triggerLeft = createStruct<OpenVR.InputDigitalActionData>(
    null,
    OpenVR.InputDigitalActionDataStruct,
  );
  private readonly triggerRight = createStruct<OpenVR.InputDigitalActionData>(
    null,
    OpenVR.InputDigitalActionDataStruct,
  );
  private readonly jumpRight = createStruct<OpenVR.InputDigitalActionData>(
    null,
    OpenVR.InputDigitalActionDataStruct,
  );
  private readonly rightClickModifierLeft = createStruct<OpenVR.InputDigitalActionData>(
    null,
    OpenVR.InputDigitalActionDataStruct,
  );
  private readonly rightClickModifierRight = createStruct<OpenVR.InputDigitalActionData>(
    null,
    OpenVR.InputDigitalActionDataStruct,
  );
  private readonly middleClickModifierLeft = createStruct<OpenVR.InputDigitalActionData>(
    null,
    OpenVR.InputDigitalActionDataStruct,
  );
  private readonly middleClickModifierRight = createStruct<OpenVR.InputDigitalActionData>(
    null,
    OpenVR.InputDigitalActionDataStruct,
  );
  private readonly spaceDragLeft = createStruct<OpenVR.InputDigitalActionData>(
    null,
    OpenVR.InputDigitalActionDataStruct,
  );
  private readonly joystickLeft = createStruct<OpenVR.InputAnalogActionData>(
    null,
    OpenVR.InputAnalogActionDataStruct,
  );
  private readonly joystickRight = createStruct<OpenVR.InputAnalogActionData>(
    null,
    OpenVR.InputAnalogActionDataStruct,
  );
  private readonly grabForceLeft = createStruct<OpenVR.InputAnalogActionData>(
    null,
    OpenVR.InputAnalogActionDataStruct,
  );
  private readonly grabForceRight = createStruct<OpenVR.InputAnalogActionData>(
    null,
    OpenVR.InputAnalogActionDataStruct,
  );

  private dualActiveActionSetBuffer: ArrayBuffer | null = null;

  /** Stable snapshot object. Inner `hmd` / `controllers.left|right` are toggled between the stable view and `null`. */
  private readonly snapshot: DirectOpenVrInputSnapshot = {
    hmd: null,
    controllers: { left: null, right: null },
    hands: { left: null, right: null },
  };

  /**
   * Update the snapshot from freshly-read pacer poses. Pass `null` for any
   * role that is unavailable / invalid this frame. Does not allocate.
   */
  update(
    hmd: OpenVrHmdEmulationPose | null,
    left: OpenVrHmdEmulationPose | null,
    right: OpenVrHmdEmulationPose | null,
    leftDeviceIndex: number = OpenVR.k_unTrackedDeviceIndexInvalid,
    rightDeviceIndex: number = OpenVR.k_unTrackedDeviceIndexInvalid,
    leftRawPose: OpenVrHmdEmulationPose | null = null,
    rightRawPose: OpenVrHmdEmulationPose | null = null,
    leftControllerType: string | null = null,
    rightControllerType: string | null = null,
    predictedSecondsToPhotons = 0,
  ): void {
    this.predictedSecondsToPhotons = Number.isFinite(predictedSecondsToPhotons)
      ? Math.max(0, predictedSecondsToPhotons)
      : 0;
    this.leftControllerType = leftControllerType;
    this.rightControllerType = rightControllerType;
    if (leftRawPose?.matrix) {
      this.leftRawMatrix.set(leftRawPose.matrix);
      this.leftRawValid = true;
      setLatestHandRawMatrix("left", this.leftRawMatrix);
    } else if (left?.matrix) {
      this.leftRawMatrix.set(left.matrix);
      this.leftRawValid = true;
      setLatestHandRawMatrix("left", this.leftRawMatrix);
    } else {
      this.leftRawValid = false;
      setLatestHandRawMatrix("left", null);
    }
    if (rightRawPose?.matrix) {
      this.rightRawMatrix.set(rightRawPose.matrix);
      this.rightRawValid = true;
      setLatestHandRawMatrix("right", this.rightRawMatrix);
    } else if (right?.matrix) {
      this.rightRawMatrix.set(right.matrix);
      this.rightRawValid = true;
      setLatestHandRawMatrix("right", this.rightRawMatrix);
    } else {
      this.rightRawValid = false;
      setLatestHandRawMatrix("right", null);
    }
    if (
      leftDeviceIndex !== this.expectedLeftDeviceIndex ||
      rightDeviceIndex !== this.expectedRightDeviceIndex
    ) {
      this.expectedLeftDeviceIndex = leftDeviceIndex;
      this.expectedRightDeviceIndex = rightDeviceIndex;
      this.rebindAttemptsForPair = 0;
      this.hasVerifiedOriginForPair = false;
      if (
        leftDeviceIndex !== OpenVR.k_unTrackedDeviceIndexInvalid ||
        rightDeviceIndex !== OpenVR.k_unTrackedDeviceIndexInvalid
      ) {
        const soon = performance.now() + ORIGIN_VERIFY_AFTER_SWITCH_MS;
        this.nextOriginVerifyAt = this.nextOriginVerifyAt === 0
          ? soon
          : Math.min(this.nextOriginVerifyAt, soon);
      }
    }

    if (hmd) {
      this.hmdBuffers.matrix.set(hmd.matrix);
      this.hmdBuffers.position[0] = hmd.position[0];
      this.hmdBuffers.position[1] = hmd.position[1];
      this.hmdBuffers.position[2] = hmd.position[2];
      this.hmdBuffers.quaternion[0] = hmd.quaternion[0];
      this.hmdBuffers.quaternion[1] = hmd.quaternion[1];
      this.hmdBuffers.quaternion[2] = hmd.quaternion[2];
      this.hmdBuffers.quaternion[3] = hmd.quaternion[3];
      this.hmdValid = true;
    } else {
      this.hmdValid = false;
    }

    if (left) {
      this.leftBuffers.position[0] = left.position[0];
      this.leftBuffers.position[1] = left.position[1];
      this.leftBuffers.position[2] = left.position[2];
      this.leftBuffers.quaternion[0] = left.quaternion[0];
      this.leftBuffers.quaternion[1] = left.quaternion[1];
      this.leftBuffers.quaternion[2] = left.quaternion[2];
      this.leftBuffers.quaternion[3] = left.quaternion[3];
      this.leftValid = true;
    } else {
      this.leftValid = false;
    }

    if (right) {
      this.rightBuffers.position[0] = right.position[0];
      this.rightBuffers.position[1] = right.position[1];
      this.rightBuffers.position[2] = right.position[2];
      this.rightBuffers.quaternion[0] = right.quaternion[0];
      this.rightBuffers.quaternion[1] = right.quaternion[1];
      this.rightBuffers.quaternion[2] = right.quaternion[2];
      this.rightBuffers.quaternion[3] = right.quaternion[3];
      this.rightValid = true;
    } else {
      this.rightValid = false;
    }

    this.snapshot.hmd = this.hmdValid ? this.hmdView : null;
    this.snapshot.controllers.left = this.leftValid ? this.leftView : null;
    this.snapshot.controllers.right = this.rightValid ? this.rightView : null;
  }

  /**
   * Initialise IVRInput, action handles, and the action manifest.
   * Call once before the first {@link updateActionState}.
   */
  initialize(vrInputPointer: number | bigint, vrSystemPointer?: number | bigint | null): void {
    if (this.inputReady) return;
    const systemPtr = vrSystemPointer == null ? null : Deno.UnsafePointer.create(
      typeof vrSystemPointer === "bigint" ? vrSystemPointer : BigInt(vrSystemPointer),
    );
    if (systemPtr) {
      const system = new OpenVR.IVRSystem(systemPtr);
      this.inputAvailable = () => system.IsInputAvailable();
    }
    const ptr = Deno.UnsafePointer.create(
      typeof vrInputPointer === "bigint" ? vrInputPointer : BigInt(vrInputPointer),
    );
    if (!ptr) throw new Error("DirectOpenVrInputSource: invalid IVRInput pointer");
    this.vrInput = new OpenVR.IVRInput(ptr);

    const manifestPath = tempFile("./resources/actions.json", import.meta.dirname!);
    let error = this.vrInput.SetActionManifestPath(manifestPath);
    if (error !== OpenVR.InputError.VRInputError_None) {
      throw new Error("DirectOpenVrInputSource: failed to set action manifest path");
    }
    this.manifestPath = manifestPath;

    const getActionHandle = (name: string): bigint => {
      const hptr = P.BigUint64P<OpenVR.ActionHandle>();
      const e = this.vrInput!.GetActionHandle(name, hptr);
      if (e !== OpenVR.InputError.VRInputError_None) {
        throw new Error(`DirectOpenVrInputSource: failed to get action handle ${name}`);
      }
      return new Deno.UnsafePointerView(hptr).getBigUint64();
    };

    this.grabLeftHandle = getActionHandle("/actions/main/in/GrabLeft");
    this.grabRightHandle = getActionHandle("/actions/main/in/GrabRight");
    try {
      this.grabForceLeftHandle = getActionHandle("/actions/main/in/GrabForceLeft");
      this.grabForceRightHandle = getActionHandle("/actions/main/in/GrabForceRight");
    } catch {
      this.grabForceLeftHandle = OpenVR.k_ulInvalidActionHandle;
      this.grabForceRightHandle = OpenVR.k_ulInvalidActionHandle;
    }
    this.triggerLeftHandle = getActionHandle("/actions/main/in/TriggerLeft");
    this.triggerRightHandle = getActionHandle("/actions/main/in/TriggerRight");
    this.joystickLeftHandle = getActionHandle("/actions/main/in/JoystickLeft");
    this.joystickRightHandle = getActionHandle("/actions/main/in/JoystickRight");
    this.rightClickModifierHandle = getActionHandle("/actions/main/in/RightClickModifier");
    this.jumpHandle = getActionHandle("/actions/main/in/Jump");
    this.middleClickModifierHandle = getActionHandle("/actions/main/in/MiddleClickModifier");
    try {
      this.spaceDragHandle = getActionHandle("/actions/main/in/SpaceDrag");
    } catch {
      // An older manifest copy without space move; everything else still works.
      this.spaceDragHandle = OpenVR.k_ulInvalidActionHandle;
    }
    try {
      this.hapticHandle = getActionHandle("/actions/main/out/Haptic");
    } catch {
      // Haptics are feedback only; input works without them.
      this.hapticHandle = OpenVR.k_ulInvalidActionHandle;
    }
    const tryGetActionHandle = (name: string): bigint => {
      try {
        return getActionHandle(name);
      } catch {
        return OpenVR.k_ulInvalidActionHandle;
      }
    };
    this.skeletonLeftHandle = tryGetActionHandle("/actions/main/in/HandSkeletonLeft");
    this.skeletonRightHandle = tryGetActionHandle("/actions/main/in/HandSkeletonRight");
    this.tipPoseLeftHandle = tryGetActionHandle("/actions/main/in/HandTipPoseLeft");
    this.tipPoseRightHandle = tryGetActionHandle("/actions/main/in/HandTipPoseRight");
    this.pinchValueLeftHandle = tryGetActionHandle("/actions/main/in/PinchValueLeft");
    this.pinchValueRightHandle = tryGetActionHandle("/actions/main/in/PinchValueRight");

    const actionSetPtr = P.BigUint64P<OpenVR.ActionSetHandle>();
    error = this.vrInput.GetActionSetHandle("/actions/main", actionSetPtr);
    if (error !== OpenVR.InputError.VRInputError_None) {
      throw new Error("DirectOpenVrInputSource: failed to get action set handle");
    }
    this.actionSetHandle = new Deno.UnsafePointerView(actionSetPtr).getBigUint64();

    const leftPathPtr = P.BigUint64P<OpenVR.InputValueHandle>();
    const leftPathErr = this.vrInput.GetInputSourceHandle("/user/hand/left", leftPathPtr);
    this.leftHandPathHandle = leftPathErr === OpenVR.InputError.VRInputError_None
      ? new Deno.UnsafePointerView(leftPathPtr).getBigUint64()
      : OpenVR.k_ulInvalidInputValueHandle;

    const rightPathPtr = P.BigUint64P<OpenVR.InputValueHandle>();
    const rightPathErr = this.vrInput.GetInputSourceHandle("/user/hand/right", rightPathPtr);
    this.rightHandPathHandle = rightPathErr === OpenVR.InputError.VRInputError_None
      ? new Deno.UnsafePointerView(rightPathPtr).getBigUint64()
      : OpenVR.k_ulInvalidInputValueHandle;

    this.dualActiveActionSetBuffer = new ArrayBuffer(OpenVR.ActiveActionSetStruct.byteSize * 2);
    this.inputReady = true;
    if (this.hapticHandle !== OpenVR.k_ulInvalidActionHandle) {
      setHapticSink((hand, pulse) => this.vibrate(hand, pulse));
    }
  }

  /** Vibration through a runtime other than IVRInput (OpenXR), until {@link resetInput}. */
  useExternalHaptics(sink: HapticSink): void {
    this.externalHaptics = sink;
    setHapticSink(sink);
  }

  /** The head and controllers from an OpenXR session, in place of the OpenVR pacer and IVRInput. */
  applyOpenXrInput(input: OpenXrInput | null): void {
    const pose = (elements: number[] | undefined): OpenVrHmdEmulationPose | null => {
      if (!elements) return null;
      const [a, b, c, , d, e, f, , g, h, i, , x, y, z] = elements as [
        number, number, number, number, number, number, number, number,
        number, number, number, number, number, number, number, number,
      ];
      const quaternion = new Float32Array(4);
      writeMatrix34RotationToQuat([[a, d, g, x], [b, e, h, y], [c, f, i, z]], quaternion);
      return {
        matrix: new Float32Array(elements),
        position: [x, y, z],
        quaternion: [quaternion[0]!, quaternion[1]!, quaternion[2]!, quaternion[3]!],
      };
    };
    const invalid = OpenVR.k_unTrackedDeviceIndexInvalid;
    const { left = null, right = null } = input?.hands ?? {};
    this.update(
      pose(input?.head),
      pose(left?.aim),
      pose(right?.aim),
      invalid,
      invalid,
      null,
      null,
      left && "openxr_controller",
      right && "openxr_controller",
    );
    this.spaceDragHeld = Boolean(left?.spaceDrag) && getSetting("spaceMoveEnabled");
    this.jumpPressed = Boolean(right?.jump);
    const threshold = getSetting("grabThreshold");
    this.grabForceLeftHeld = applyGrabThreshold(
      left?.squeeze ?? 0,
      this.grabForceLeftHeld,
      threshold,
    );
    this.grabForceRightHeld = applyGrabThreshold(
      right?.squeeze ?? 0,
      this.grabForceRightHeld,
      threshold,
    );
    this.leftView.grab = this.grabForceLeftHeld && !this.spaceDragHeld ? 1 : 0;
    this.rightView.grab = this.grabForceRightHeld ? 1 : 0;
    this.leftView.grabForce = this.spaceDragHeld ? 0 : left?.squeeze ?? 0;
    this.rightView.grabForce = right?.squeeze ?? 0;
    for (
      const [side, hand, view] of [
        ["left", left, this.leftView],
        ["right", right, this.rightView],
      ] as const
    ) {
      view.trigger = applyGrabThreshold(hand?.trigger ?? 0, view.trigger > 0, 0.5) ? 1 : 0;
      view.joystick[0] = hand?.stick[0] ?? 0;
      view.joystick[1] = hand?.stick[1] ?? 0;
      this.rightClickModifier[side] = Boolean(hand?.rightClick);
      this.middleClickModifier[side] = Boolean(hand?.middleClick);
      this.inputPriority(side);
    }
  }

  /** One vibration pulse on a hand (see `classes/environment/haptics.ts`). */
  vibrate(hand: "left" | "right", pulse: HapticPulse): void {
    if (this.externalHaptics) return this.externalHaptics(hand, pulse);
    if (!this.vrInput || !this.inputReady) return;
    const device = hand === "left" ? this.leftHandPathHandle : this.rightHandPathHandle;
    if (device === OpenVR.k_ulInvalidInputValueHandle) return;
    this.vrInput.TriggerHapticVibrationAction(
      this.hapticHandle,
      0,
      pulse.durationS,
      pulse.frequency,
      pulse.amplitude,
      device,
    );
  }

  /** Whether any of this hand's controls is held. */
  controlsInUse(hand: "left" | "right"): boolean {
    const controller = hand === "left" ? this.leftView : this.rightView;
    return controller.trigger > 0 || controller.grab > 0 ||
      Math.abs(controller.joystick[0]) > 0.1 || Math.abs(controller.joystick[1]) > 0.1 ||
      this.rightClickModifier[hand] || this.middleClickModifier[hand];
  }

  /** Updates whether PetPlay UI holds this hand's controls; also its action set's priority. */
  private inputPriority(hand: "left" | "right"): number {
    const { position, quaternion } = hand === "left" ? this.leftView : this.rightView;
    return gameInputBlocking.priority(
      hand,
      this.controlsInUse(hand),
      getExternalRayFocus(hand),
      position,
      quaternion,
    );
  }

  /**
   * Call OpenVR `UpdateActionState` and sample digital action data for
   * trigger / grab. Must be invoked each frame before {@link getSnapshot}.
   * Does not allocate.
   */
  updateActionState(): void {
    if (!this.vrInput || !this.inputReady) return;

    const b = this.dualActiveActionSetBuffer!;
    const w = OpenVR.ActiveActionSetStruct.byteSize;
    const view0 = new DataView(b, 0, w);
    const view1 = new DataView(b, w, w);
    const priority = (hand: "left" | "right") => this.inputPriority(hand);
    const base = {
      ulActionSet: this.actionSetHandle,
      ulSecondaryActionSet: 0n as OpenVR.ActionSetHandle,
      unPadding: 0,
      nPriority: 0,
    };
    OpenVR.ActiveActionSetStruct.write(
      {
        ...base,
        ulRestrictedToDevice: this.leftHandPathHandle,
        nPriority: this.leftHandPathHandle === OpenVR.k_ulInvalidInputValueHandle
          ? 0
          : priority("left"),
      },
      view0,
    );
    OpenVR.ActiveActionSetStruct.write(
      {
        ...base,
        ulRestrictedToDevice: this.rightHandPathHandle,
        nPriority: this.rightHandPathHandle === OpenVR.k_ulInvalidInputValueHandle
          ? 0
          : priority("right"),
      },
      view1,
    );
    const ptr = Deno.UnsafePointer.of(b) as Deno.PointerValue<OpenVR.ActiveActionSet>;
    const error = this.vrInput.UpdateActionState(ptr, w, 2);
    if (error !== OpenVR.InputError.VRInputError_None) return;

    this.vrInput.GetDigitalActionData(
      this.grabLeftHandle,
      this.grabLeft[0],
      OpenVR.InputDigitalActionDataStruct.byteSize,
      this.leftHandPathHandle,
    );
    this.vrInput.GetDigitalActionData(
      this.grabRightHandle,
      this.grabRight[0],
      OpenVR.InputDigitalActionDataStruct.byteSize,
      this.rightHandPathHandle,
    );
    this.vrInput.GetDigitalActionData(
      this.triggerLeftHandle,
      this.triggerLeft[0],
      OpenVR.InputDigitalActionDataStruct.byteSize,
      this.leftHandPathHandle,
    );
    this.vrInput.GetDigitalActionData(
      this.triggerRightHandle,
      this.triggerRight[0],
      OpenVR.InputDigitalActionDataStruct.byteSize,
      this.rightHandPathHandle,
    );
    this.vrInput.GetDigitalActionData(
      this.rightClickModifierHandle,
      this.rightClickModifierLeft[0],
      OpenVR.InputDigitalActionDataStruct.byteSize,
      this.leftHandPathHandle,
    );
    this.vrInput.GetDigitalActionData(
      this.rightClickModifierHandle,
      this.rightClickModifierRight[0],
      OpenVR.InputDigitalActionDataStruct.byteSize,
      this.rightHandPathHandle,
    );
    this.vrInput.GetDigitalActionData(
      this.jumpHandle,
      this.jumpRight[0],
      OpenVR.InputDigitalActionDataStruct.byteSize,
      this.rightHandPathHandle,
    );
    this.vrInput.GetDigitalActionData(
      this.middleClickModifierHandle,
      this.middleClickModifierLeft[0],
      OpenVR.InputDigitalActionDataStruct.byteSize,
      this.leftHandPathHandle,
    );
    this.vrInput.GetDigitalActionData(
      this.middleClickModifierHandle,
      this.middleClickModifierRight[0],
      OpenVR.InputDigitalActionDataStruct.byteSize,
      this.rightHandPathHandle,
    );
    if (
      getSetting("spaceMoveEnabled") &&
      this.spaceDragHandle !== OpenVR.k_ulInvalidActionHandle
    ) {
      this.vrInput.GetDigitalActionData(
        this.spaceDragHandle,
        this.spaceDragLeft[0],
        OpenVR.InputDigitalActionDataStruct.byteSize,
        this.leftHandPathHandle,
      );
      const drag = OpenVR.InputDigitalActionDataStruct.read(this.spaceDragLeft[1]);
      this.spaceDragHeld = Boolean(drag.bActive && drag.bState);
    } else {
      this.spaceDragHeld = false;
    }
    this.vrInput.GetAnalogActionData(
      this.joystickLeftHandle,
      this.joystickLeft[0],
      OpenVR.InputAnalogActionDataStruct.byteSize,
      this.leftHandPathHandle,
    );
    this.vrInput.GetAnalogActionData(
      this.joystickRightHandle,
      this.joystickRight[0],
      OpenVR.InputAnalogActionDataStruct.byteSize,
      this.rightHandPathHandle,
    );
    let grabForceLActive = false;
    let grabForceRActive = false;
    this.leftView.grabForce = this.rightView.grabForce = null;
    if (this.grabForceLeftHandle !== OpenVR.k_ulInvalidActionHandle) {
      this.vrInput.GetAnalogActionData(
        this.grabForceLeftHandle,
        this.grabForceLeft[0],
        OpenVR.InputAnalogActionDataStruct.byteSize,
        this.leftHandPathHandle,
      );
      const forceL = OpenVR.InputAnalogActionDataStruct.read(this.grabForceLeft[1]);
      if (forceL.bActive) {
        grabForceLActive = true;
        this.leftView.grabForce = this.spaceDragHeld ? 0 : forceL.x;
        this.grabForceLeftHeld = applyGrabThreshold(
          forceL.x,
          this.grabForceLeftHeld,
          getSetting("grabThreshold"),
        );
      } else {
        this.grabForceLeftHeld = false;
      }
    }
    if (this.grabForceRightHandle !== OpenVR.k_ulInvalidActionHandle) {
      this.vrInput.GetAnalogActionData(
        this.grabForceRightHandle,
        this.grabForceRight[0],
        OpenVR.InputAnalogActionDataStruct.byteSize,
        this.rightHandPathHandle,
      );
      const forceR = OpenVR.InputAnalogActionDataStruct.read(this.grabForceRight[1]);
      if (forceR.bActive) {
        grabForceRActive = true;
        this.rightView.grabForce = forceR.x;
        this.grabForceRightHeld = applyGrabThreshold(
          forceR.x,
          this.grabForceRightHeld,
          getSetting("grabThreshold"),
        );
      } else {
        this.grabForceRightHeld = false;
      }
    }

    const grabL = OpenVR.InputDigitalActionDataStruct.read(this.grabLeft[1]);
    const grabR = OpenVR.InputDigitalActionDataStruct.read(this.grabRight[1]);
    const trigL = OpenVR.InputDigitalActionDataStruct.read(this.triggerLeft[1]);
    const trigR = OpenVR.InputDigitalActionDataStruct.read(this.triggerRight[1]);
    const joystickL = OpenVR.InputAnalogActionDataStruct.read(this.joystickLeft[1]);
    const joystickR = OpenVR.InputAnalogActionDataStruct.read(this.joystickRight[1]);
    const rightModL = OpenVR.InputDigitalActionDataStruct.read(this.rightClickModifierLeft[1]);
    const rightModR = OpenVR.InputDigitalActionDataStruct.read(this.rightClickModifierRight[1]);
    const middleModL = OpenVR.InputDigitalActionDataStruct.read(this.middleClickModifierLeft[1]);
    const middleModR = OpenVR.InputDigitalActionDataStruct.read(this.middleClickModifierRight[1]);

    const leftGrabDown = grabForceLActive
      ? this.grabForceLeftHeld
      : Boolean(grabL.bActive && grabL.bState);
    const rightGrabDown = grabForceRActive
      ? this.grabForceRightHeld
      : Boolean(grabR.bActive && grabR.bState);

    // Index starts space drag with a grip chord: the grip must not also grab what it points at.
    this.leftBuffers.grab[0] = leftGrabDown && !this.spaceDragHeld ? 1 : 0;
    this.rightBuffers.grab[0] = rightGrabDown ? 1 : 0;
    this.leftBuffers.trigger[0] = trigL.bActive && trigL.bState ? 1 : 0;
    this.rightBuffers.trigger[0] = trigR.bActive && trigR.bState ? 1 : 0;
    this.leftBuffers.joystick[0] = joystickL.bActive ? joystickL.x : 0;
    this.leftBuffers.joystick[1] = joystickL.bActive ? joystickL.y : 0;
    this.rightBuffers.joystick[0] = joystickR.bActive ? joystickR.x : 0;
    this.rightBuffers.joystick[1] = joystickR.bActive ? joystickR.y : 0;
    this.rightClickModifier.left = Boolean(rightModL.bActive && rightModL.bState);
    this.rightClickModifier.right = Boolean(rightModR.bActive && rightModR.bState);
    this.middleClickModifier.left = Boolean(middleModL.bActive && middleModL.bState);
    const jump = OpenVR.InputDigitalActionDataStruct.read(this.jumpRight[1]);
    this.jumpPressed = Boolean(jump.bActive && jump.bState);
    this.middleClickModifier.right = Boolean(middleModR.bActive && middleModR.bState);

    // Sync scalar snapshot properties (they are not live references like Float32Arrays)
    this.leftView.grab = this.leftBuffers.grab[0];
    this.leftView.trigger = this.leftBuffers.trigger[0];
    this.rightView.grab = this.rightBuffers.grab[0];
    this.rightView.trigger = this.rightBuffers.trigger[0];

    this.leftHandValid = this.sampleHandSkeleton("left");
    this.rightHandValid = this.sampleHandSkeleton("right");
    this.snapshot.hands.left = this.leftHandValid ? this.leftHandView : null;
    this.snapshot.hands.right = this.rightHandValid ? this.rightHandView : null;

    this.maybeRepairStaleActionOrigins(trigL, trigR);
  }

  private sampleHandSkeleton(side: "left" | "right"): boolean {
    if (!this.vrInput || !this.inputReady) return false;
    if (!featureEnabled("handTracking")) return false;
    const handTrackingEnabled = getSetting("handTracking") ||
      Deno.env.get("PETPLAY_HAND_TRACKING") === "1";
    if (!handTrackingEnabled) return false;
    const isLeft = side === "left";
    const skeletonHandle = isLeft ? this.skeletonLeftHandle : this.skeletonRightHandle;
    const rawValid = isLeft ? this.leftRawValid : this.rightRawValid;
    if (skeletonHandle === OpenVR.k_ulInvalidActionHandle || !rawValid) return false;

    const controllerType = isLeft ? this.leftControllerType : this.rightControllerType;
    const isKnownHandDevice = isHandTrackingControllerType(controllerType);

    const skelStruct = isLeft ? this.skeletalDataLeft : this.skeletalDataRight;
    const skelErr = this.vrInput.GetSkeletalActionData(
      skeletonHandle,
      skelStruct[0],
      OpenVR.InputSkeletalActionDataStruct.byteSize,
    );
    if (skelErr !== OpenVR.InputError.VRInputError_None) return false;
    const skelData = OpenVR.InputSkeletalActionDataStruct.read(skelStruct[1]);
    if (!skelData.bActive) return false;

    this.trackingLevelBuf[0] = 0;
    const levelPtr = Deno.UnsafePointer.of(this.trackingLevelBuf) as Deno.PointerValue<
      OpenVR.SkeletalTrackingLevel
    >;
    const levelErr = this.vrInput.GetSkeletalTrackingLevel(skeletonHandle, levelPtr);
    const trackingLevel = levelErr === OpenVR.InputError.VRInputError_None
      ? this.trackingLevelBuf[0]!
      : 0;

    // Only expose as a WebXR XRHand when the device is an optical hand-tracking source
    // (or reports Full skeletal tracking rather than controller-estimated/partial finger curl).
    if (
      !isKnownHandDevice &&
      trackingLevel !== OpenVR.SkeletalTrackingLevel.VRSkeletalTracking_Full
    ) {
      return false;
    }

    const boneBuffer = isLeft ? this.boneBufferLeft : this.boneBufferRight;
    const boneView = isLeft ? this.boneViewLeft : this.boneViewRight;
    const bonePtr = Deno.UnsafePointer.of(boneBuffer) as Deno.PointerValue<OpenVR.BoneTransform>;
    const boneErr = this.vrInput.GetSkeletalBoneData(
      skeletonHandle,
      OpenVR.SkeletalTransformSpace.VRSkeletalTransformSpace_Model,
      OpenVR.SkeletalMotionRange.VRSkeletalMotionRange_WithoutController,
      bonePtr,
      OPENVR_SKELETON_BONE_COUNT,
    );
    if (boneErr !== OpenVR.InputError.VRInputError_None) return false;

    const rawMatrix = isLeft ? this.leftRawMatrix : this.rightRawMatrix;
    const handView = isLeft ? this.leftHandView : this.rightHandView;
    convertOpenVrSkeletonToWebXrJoints(rawMatrix, boneView, side, handView.jointMatrices);
    handView.trackingLevel = trackingLevel;

    // Target ray pose: prefer IVRInput `/pose/tip` when bound & valid, else fall back to raw/controller pose.
    let usedTipPose = false;
    const tipPoseHandle = isLeft ? this.tipPoseLeftHandle : this.tipPoseRightHandle;
    if (tipPoseHandle !== OpenVR.k_ulInvalidActionHandle) {
      const tipStruct = isLeft ? this.tipPoseLeft : this.tipPoseRight;
      const tipErr = this.vrInput.GetPoseActionDataRelativeToNow(
        tipPoseHandle,
        playspaceFrame.universe,
        this.predictedSecondsToPhotons,
        tipStruct[0],
        OpenVR.InputPoseActionDataStruct.byteSize,
        isLeft ? this.leftHandPathHandle : this.rightHandPathHandle,
      );
      if (tipErr === OpenVR.InputError.VRInputError_None) {
        const poseData = OpenVR.InputPoseActionDataStruct.read(tipStruct[1]);
        if (poseData.bActive && poseData.pose.bPoseIsValid) {
          const rows = poseData.pose.mDeviceToAbsoluteTracking.m.map((r) => Array.from(r)) as [
            [number, number, number, number],
            [number, number, number, number],
            [number, number, number, number],
          ];
          if (playspaceFrame.active) playspaceFrame.poseRowsFromRaw(rows);
          handView.targetRayPosition[0] = rows[0][3];
          handView.targetRayPosition[1] = rows[1][3];
          handView.targetRayPosition[2] = rows[2][3];
          writeMatrix34RotationToQuat(rows, handView.targetRayQuaternion);
          usedTipPose = true;
        }
      }
    }
    if (!usedTipPose) {
      const ctrlBuffers = isLeft ? this.leftBuffers : this.rightBuffers;
      handView.targetRayPosition.set(ctrlBuffers.position);
      handView.targetRayQuaternion.set(ctrlBuffers.quaternion);
    }

    // Pinch strength: prefer analog PinchValue action, then digital trigger, then tip distance.
    let pinch = isLeft ? this.leftView.trigger : this.rightView.trigger;
    const pinchHandle = isLeft ? this.pinchValueLeftHandle : this.pinchValueRightHandle;
    if (pinchHandle !== OpenVR.k_ulInvalidActionHandle) {
      const pinchStruct = isLeft ? this.pinchValueLeft : this.pinchValueRight;
      const pinchErr = this.vrInput.GetAnalogActionData(
        pinchHandle,
        pinchStruct[0],
        OpenVR.InputAnalogActionDataStruct.byteSize,
        isLeft ? this.leftHandPathHandle : this.rightHandPathHandle,
      );
      if (pinchErr === OpenVR.InputError.VRInputError_None) {
        const analog = OpenVR.InputAnalogActionDataStruct.read(pinchStruct[1]);
        if (analog.bActive) {
          pinch = Math.max(0, Math.min(1, analog.x));
        }
      }
    } else if (pinch <= 0) {
      pinch = computePinchStrengthFromJoints(handView.jointMatrices);
    }
    handView.pinch = pinch;
    handView.grab = isLeft ? this.leftView.grab : this.rightView.grab;
    return true;
  }

  /**
   * SteamVR can leave `IVRInput` bound to disconnected Quest hand-tracking devices
   * (`svl_hand_interaction_augmented` / `shuttlecock`) after switching back to physical
   * controllers, leaving triggers bound to the dead device and joysticks/buttons inactive.
   * Re-applying the action manifest forces SteamVR to rebind to the active hand roles.
   */
  private maybeRepairStaleActionOrigins(
    trigL: { bActive: number | boolean; activeOrigin: bigint },
    trigR: { bActive: number | boolean; activeOrigin: bigint },
  ): void {
    if (!this.vrInput || !this.manifestPath) return;
    if (
      this.expectedLeftDeviceIndex === OpenVR.k_unTrackedDeviceIndexInvalid &&
      this.expectedRightDeviceIndex === OpenVR.k_unTrackedDeviceIndexInvalid
    ) {
      return;
    }
    const now = performance.now();
    if (now < this.nextOriginVerifyAt) return;
    this.nextOriginVerifyAt = now + ORIGIN_VERIFY_INTERVAL_MS;

    const readOriginDevice = (
      action: { bActive: number | boolean; activeOrigin: bigint },
    ): number | null => {
      if (!action.bActive || action.activeOrigin === OpenVR.k_ulInvalidInputValueHandle) {
        return null;
      }
      const err = this.vrInput!.GetOriginTrackedDeviceInfo(
        action.activeOrigin,
        this.originInfo[0],
        OpenVR.InputOriginInfoStruct.byteSize,
      );
      if (err !== OpenVR.InputError.VRInputError_None) return null;
      return OpenVR.InputOriginInfoStruct.read(this.originInfo[1]).trackedDeviceIndex;
    };

    const mismatch = describeStaleActionOriginMismatch(
      {
        expectedDeviceIndex: this.expectedLeftDeviceIndex,
        actionActive: Boolean(trigL.bActive),
        originDeviceIndex: readOriginDevice(trigL),
      },
      {
        expectedDeviceIndex: this.expectedRightDeviceIndex,
        actionActive: Boolean(trigR.bActive),
        originDeviceIndex: readOriginDevice(trigR),
      },
      OpenVR.k_unTrackedDeviceIndexInvalid,
      // Once this controller pair has already reported matching active origins, both hands going
      // inactive (SteamVR dashboard open, overlay focus loss, controller standby) is normal and
      // must not trigger synchronous 115-165ms SetActionManifestPath stalls. Still rebind if an
      // action reports a wrong originDeviceIndex.
      { allowInactiveMismatch: !this.hasVerifiedOriginForPair },
    );

    if (!mismatch) {
      this.repairStuckInactiveActions(now, Boolean(trigL.bActive), Boolean(trigR.bActive));
      if (
        (this.expectedLeftDeviceIndex === OpenVR.k_unTrackedDeviceIndexInvalid ||
          Boolean(trigL.bActive)) &&
        (this.expectedRightDeviceIndex === OpenVR.k_unTrackedDeviceIndexInvalid ||
          Boolean(trigR.bActive))
      ) {
        this.hasVerifiedOriginForPair = true;
        this.rebindAttemptsForPair = 0;
      }
      return;
    }
    const bothInactive = !trigL.bActive && !trigR.bActive;
    if (bothInactive) {
      // Inactive actions while the SteamVR dashboard has input focus or while Quest controllers
      // are out of view / in hand-tracking mode are normal — do not stall with SetActionManifestPath.
      if (this.inputAvailable) {
        try {
          if (!this.inputAvailable()) return;
        } catch {
          return;
        }
      }
      if (!this.hasLeftController() && !this.hasRightController()) return;
    }
    const maxAttempts = bothInactive
      ? 1
      : MAX_MANIFEST_REBIND_ATTEMPTS_PER_PAIR;
    if (
      this.rebindAttemptsForPair >= maxAttempts ||
      now - this.lastManifestRebindAt < MANIFEST_REBIND_COOLDOWN_MS
    ) {
      return;
    }

    this.lastManifestRebindAt = now;
    this.rebindAttemptsForPair++;
    const err = this.vrInput.SetActionManifestPath(this.manifestPath);
    console.warn(
      `[DirectOpenVrInputSource] re-applied action manifest after stale IVRInput origin (${mismatch}) err=${err}`,
    );
  }

  /**
   * After headset standby SteamVR can leave a verified pair's actions inactive for good while
   * still reporting input as ours; only a dashboard round trip brought them back. Inactive with
   * input available for `STUCK_INACTIVE_REBIND_AFTER_MS` re-applies the manifest once per
   * episode (one stall at wake-up, not one per dashboard open). An episode ends when every
   * tracked controller's actions are active again or no controller is tracked.
   */
  private repairStuckInactiveActions(now: number, leftActive: boolean, rightActive: boolean): void {
    if (!this.hasVerifiedOriginForPair || !this.inputAvailable || !this.vrInput) return;
    const invalid = OpenVR.k_unTrackedDeviceIndexInvalid;
    // Only tracked controllers count: during standby they are untracked, which re-arms the rebind.
    const leftStuck = this.expectedLeftDeviceIndex !== invalid && this.hasLeftController() &&
      !leftActive;
    const rightStuck = this.expectedRightDeviceIndex !== invalid && this.hasRightController() &&
      !rightActive;
    if (!leftStuck && !rightStuck) {
      if (this.stuckRebindDone && (leftActive || rightActive)) {
        console.warn("[DirectOpenVrInputSource] controller actions active again");
      }
      this.stuckInactiveSince = 0;
      this.stuckRebindDone = false;
      return;
    }
    let available = false;
    try {
      available = this.inputAvailable();
    } catch {
      return;
    }
    if (!available) {
      this.stuckInactiveSince = 0;
      return;
    }
    if (this.stuckInactiveSince === 0) {
      this.stuckInactiveSince = now;
      return;
    }
    if (this.stuckRebindDone || now - this.stuckInactiveSince < STUCK_INACTIVE_REBIND_AFTER_MS) {
      return;
    }
    this.stuckRebindDone = true;
    this.lastManifestRebindAt = now;
    const err = this.vrInput.SetActionManifestPath(this.manifestPath!);
    console.warn(
      `[DirectOpenVrInputSource] controller actions inactive for ${
        Math.round(now - this.stuckInactiveSince)
      }ms with input available (left=${leftStuck ? "inactive" : "ok"} right=${
        rightStuck ? "inactive" : "ok"
      }); re-applied action manifest err=${err}`,
    );
  }

  /** Right A clicked (VRChat's jump), for the VRChat origin's locomotion model. */
  isJumpPressed(): boolean {
    return this.jumpPressed;
  }

  /** Left stick click, held: drag the playspace (`classes/playspaceMover.ts`). */
  isSpaceDragHeld(): boolean {
    return this.spaceDragHeld;
  }

  getDesktopMouseButton(hand: "left" | "right"): "left" | "middle" | "right" {
    if (this.rightClickModifier[hand]) return "right";
    if (this.middleClickModifier[hand]) return "middle";
    return "left";
  }

  /** Reset IVRInput state so the source stops reading actions. */
  resetInput(): void {
    gameInputBlocking.reset();
    setHapticSink(null);
    this.externalHaptics = null;
    this.hapticHandle = OpenVR.k_ulInvalidActionHandle;
    this.skeletonLeftHandle = OpenVR.k_ulInvalidActionHandle;
    this.skeletonRightHandle = OpenVR.k_ulInvalidActionHandle;
    this.tipPoseLeftHandle = OpenVR.k_ulInvalidActionHandle;
    this.tipPoseRightHandle = OpenVR.k_ulInvalidActionHandle;
    this.pinchValueLeftHandle = OpenVR.k_ulInvalidActionHandle;
    this.pinchValueRightHandle = OpenVR.k_ulInvalidActionHandle;
    this.leftHandValid = false;
    this.rightHandValid = false;
    this.snapshot.hands.left = null;
    this.snapshot.hands.right = null;
    this.vrInput = null;
    this.inputReady = false;
    this.manifestPath = null;
    this.expectedLeftDeviceIndex = OpenVR.k_unTrackedDeviceIndexInvalid;
    this.expectedRightDeviceIndex = OpenVR.k_unTrackedDeviceIndexInvalid;
    this.nextOriginVerifyAt = 0;
    this.lastManifestRebindAt = 0;
    this.rebindAttemptsForPair = 0;
    this.hasVerifiedOriginForPair = false;
    this.inputAvailable = null;
    this.stuckInactiveSince = 0;
    this.stuckRebindDone = false;
    this.grabLeftHandle = OpenVR.k_ulInvalidActionHandle;
    this.grabRightHandle = OpenVR.k_ulInvalidActionHandle;
    this.grabForceLeftHandle = OpenVR.k_ulInvalidActionHandle;
    this.grabForceRightHandle = OpenVR.k_ulInvalidActionHandle;
    this.grabForceLeftHeld = false;
    this.grabForceRightHeld = false;
    this.triggerLeftHandle = OpenVR.k_ulInvalidActionHandle;
    this.triggerRightHandle = OpenVR.k_ulInvalidActionHandle;
    this.joystickLeftHandle = OpenVR.k_ulInvalidActionHandle;
    this.joystickRightHandle = OpenVR.k_ulInvalidActionHandle;
    this.rightClickModifierHandle = OpenVR.k_ulInvalidActionHandle;
    this.jumpHandle = OpenVR.k_ulInvalidActionHandle;
    this.jumpPressed = false;
    this.middleClickModifierHandle = OpenVR.k_ulInvalidActionHandle;
    this.spaceDragHandle = OpenVR.k_ulInvalidActionHandle;
    this.spaceDragHeld = false;
    this.rightClickModifier.left = false;
    this.rightClickModifier.right = false;
    this.middleClickModifier.left = false;
    this.middleClickModifier.right = false;
    this.actionSetHandle = OpenVR.k_ulInvalidActionSetHandle;
    this.leftHandPathHandle = OpenVR.k_ulInvalidInputValueHandle;
    this.rightHandPathHandle = OpenVR.k_ulInvalidInputValueHandle;
    this.dualActiveActionSetBuffer = null;
  }

  /** Clear all validity flags without zeroing buffers. */
  clear(): void {
    this.hmdValid = false;
    this.leftValid = false;
    this.rightValid = false;
    this.leftRawValid = false;
    this.rightRawValid = false;
    this.leftHandValid = false;
    this.rightHandValid = false;
    this.snapshot.hmd = null;
    this.snapshot.controllers.left = null;
    this.snapshot.controllers.right = null;
    this.snapshot.hands.left = null;
    this.snapshot.hands.right = null;
  }

  /**
   * Read-only snapshot accessor. The returned object identity is stable across
   * frames and its inner `Float32Array` fields are shared mutating buffers.
   */
  getSnapshot(): DirectOpenVrInputSnapshot {
    return this.snapshot;
  }

  hasHmd(): boolean {
    return this.hmdValid;
  }

  hasLeftController(): boolean {
    return this.leftValid;
  }

  hasRightController(): boolean {
    return this.rightValid;
  }

  /** True when `side` has a valid pose from a non-hand-tracking (physical) controller. */
  isPhysicalControllerActive(side: "left" | "right"): boolean {
    const valid = side === "left" ? this.leftValid : this.rightValid;
    if (!valid) return false;
    const type = side === "left" ? this.leftControllerType : this.rightControllerType;
    return type != null && !isHandTrackingControllerType(type);
  }
}
