/**
 * Each hand's target-ray ("tip") transform in its controller's device space, read from SteamVR
 * the way PetPlay reads it (`OpenVrControllerTipPoseResolver`: the render model's `tip`
 * component). The XR bridge hands it to a 2D client, which places a controller so that its tip,
 * not its raw pose, lies on the cursor's ray: then SteamVR, VRChat and PetPlay all hit what the
 * cursor is over. See markdown/lab/README.md (the 2D controller).
 */
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import { stringToPointer } from "../submodules/OpenVR_TS_Bindings_Deno/utils.ts";
import { getOpenVrLibraryPath } from "./nativeLibraryPaths.ts";
import { OpenVrControllerTipPoseResolver } from "./openVrControllerTipPose.ts";

/** Column-major 4×4 device-from-tip transform per hand; absent when that hand is not tracked. */
export type ControllerAim = { left?: number[]; right?: number[] };

export class OpenVrControllerAim {
  private constructor(
    private readonly system: OpenVR.IVRSystem,
    private readonly tips: OpenVrControllerTipPoseResolver,
  ) {}

  /** Joins the running SteamVR as a background application; null when there is none. */
  static open(): OpenVrControllerAim | null {
    if (!OpenVR.initializeOpenVR(getOpenVrLibraryPath())) return null;
    const error = new Int32Array(1);
    const errorPointer = Deno.UnsafePointer.of(error) as OpenVR.InitErrorPTRType;
    OpenVR.VR_InitInternal(errorPointer, OpenVR.ApplicationType.VRApplication_Background);
    if (error[0]) return null;
    const required = (name: string) => {
      const pointer = OpenVR.VR_GetGenericInterface(stringToPointer(name), errorPointer);
      if (!pointer || error[0]) throw new Error(`OpenVR ${name} unavailable: ${error[0]}`);
      return pointer;
    };
    try {
      const systemPointer = required(OpenVR.IVRSystem_Version);
      return new OpenVrControllerAim(
        new OpenVR.IVRSystem(systemPointer),
        new OpenVrControllerTipPoseResolver(
          systemPointer,
          required(OpenVR.IVRRenderModels_Version),
        ),
      );
    } catch {
      OpenVR.VR_ShutdownInternal();
      return null;
    }
  }

  read(): ControllerAim {
    const aim: ControllerAim = {};
    for (
      const [hand, role] of [
        ["left", OpenVR.TrackedControllerRole.TrackedControllerRole_LeftHand],
        ["right", OpenVR.TrackedControllerRole.TrackedControllerRole_RightHand],
      ] as const
    ) {
      const index = this.system.GetTrackedDeviceIndexForControllerRole(role);
      if (index === OpenVR.k_unTrackedDeviceIndexInvalid) continue;
      aim[hand] = Array.from(this.tips.getTipOffsetMatrix(index));
    }
    return aim;
  }

  close(): void {
    OpenVR.VR_ShutdownInternal();
  }
}
