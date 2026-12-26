/**
 * Each hand's target-ray ("tip") transform in its controller's device space, read from SteamVR
 * the way PetPlay reads it (`OpenVrControllerTipPoseResolver`: the render model's `tip`
 * component). The XR bridge hands it to a 2D client, which places a controller so that its tip,
 * not its raw pose, lies on the cursor's ray: then SteamVR, VRChat and PetPlay all hit what the
 * cursor is over. See markdown/lab/README.md (the 2D controller).
 *
 * Also what has the scene and whether the dashboard is open (`scene`), for the 2D controller's
 * VRChat mode.
 */
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import { stringToPointer } from "../submodules/OpenVR_TS_Bindings_Deno/utils.ts";
import { getOpenVrLibraryPath } from "./nativeLibraryPaths.ts";
import { OpenVrControllerTipPoseResolver } from "./openVrControllerTipPose.ts";

/** Column-major 4×4 device-from-tip transform per hand; absent when that hand is not tracked. */
export type ControllerAim = { left?: number[]; right?: number[] };

/** The scene application (lowercase executable name without `.exe`, e.g. `vrchat`), if any. */
export type SceneState = { app: string | null; dashboard: boolean };

export class OpenVrControllerAim {
  private constructor(
    private readonly system: OpenVR.IVRSystem,
    private readonly tips: OpenVrControllerTipPoseResolver,
    private readonly compositor: OpenVR.IVRCompositor,
    private readonly overlay: OpenVR.IVROverlay,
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
        new OpenVR.IVRCompositor(required(OpenVR.IVRCompositor_Version)),
        new OpenVR.IVROverlay(required(OpenVR.IVROverlay_Version)),
      );
    } catch {
      OpenVR.VR_ShutdownInternal();
      return null;
    }
  }

  read(): ControllerAim {
    // Always query SteamVR's current render model rather than returning a 500 ms TTL-cached tip
    // matrix (e.g. right after switching between visible Quest Touch and hidden 2D models).
    this.tips.invalidate();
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

  models(): { left: string | null; right: string | null } {
    this.tips.invalidate();
    const leftIdx = this.system.GetTrackedDeviceIndexForControllerRole(
      OpenVR.TrackedControllerRole.TrackedControllerRole_LeftHand,
    );
    const rightIdx = this.system.GetTrackedDeviceIndexForControllerRole(
      OpenVR.TrackedControllerRole.TrackedControllerRole_RightHand,
    );
    if (leftIdx !== OpenVR.k_unTrackedDeviceIndexInvalid) this.tips.getTipOffsetMatrix(leftIdx);
    if (rightIdx !== OpenVR.k_unTrackedDeviceIndexInvalid) this.tips.getTipOffsetMatrix(rightIdx);
    return {
      left: leftIdx === OpenVR.k_unTrackedDeviceIndexInvalid
        ? null
        : this.tips.lastRenderModel(leftIdx),
      right: rightIdx === OpenVR.k_unTrackedDeviceIndexInvalid
        ? null
        : this.tips.lastRenderModel(rightIdx),
    };
  }

  /**
   * The scene app by its process: `IVRApplications::GetApplicationKeyByProcessId` can't return a
   * key through these bindings, and the executable name is as good (`S:\common\VRChat\VRChat.exe`
   * under Proton).
   */
  scene(): SceneState {
    const pid = this.compositor.GetCurrentSceneFocusProcess();
    let app: string | null = null;
    if (pid) {
      try {
        const argv0 = Deno.readTextFileSync(`/proc/${pid}/cmdline`).split("\0")[0];
        app = argv0.split(/[\\/]/).at(-1)!.replace(/\.exe$/i, "").toLowerCase() || null;
      } catch {
        // Gone, or not ours to read.
      }
    }
    return { app, dashboard: this.overlay.IsDashboardVisible() };
  }

  close(): void {
    OpenVR.VR_ShutdownInternal();
  }
}
