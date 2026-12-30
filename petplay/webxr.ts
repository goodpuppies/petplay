import { SceneSources } from "../classes/sceneActors/sceneSources.ts";
import type { SceneSourceRequest } from "../classes/sceneActors/protocol.ts";
import { requireLocalActor } from "../classes/sharedScene/localActor.ts";
import {
  replayModChrome,
  replayModShell,
  webxrModHandlers,
} from "../classes/mods/webxrModShell.ts";
import {
  assignInstanceManager,
  assignInstanceSource,
  sharedSceneSession,
  withholdOwnedDisplays,
  remoteDisplayEntries,
  instanceManagerActor,
  receiveInstanceObjects,
} from "../classes/environment/remoteDisplayScene.ts";
import type { InstanceObjectsUpdate } from "../classes/instanceManager.ts";
import {
  getPassthroughKey,
  parsePassthroughKey,
  setPassthroughKey,
} from "../classes/environment/passthroughKeyStore.ts";
import {
  type PeerUpdateEntry,
  type PeerTrustPromptItem,
  peerTrustPromptStore,
} from "../classes/environment/peerTrustPromptStore.ts";
import { initializeLinuxScheduling } from "../classes/linuxScheduling.ts";
import { getRenderScale, subscribeRenderResolution } from "../classes/renderResolution.ts";
import {
  DEFAULT_HEAD_CAMERA_OFFSET,
  HEAD_CAMERA_ZOOM,
  headCameraPose,
} from "../classes/vrchatDepth/headCamera.ts";
import { DirectCameraControl } from "../classes/vrchatDepth/directCameraControl.ts";
import {
  environmentFromRecord,
  setEnvironmentLighting,
} from "../classes/vrchatDepth/environmentLighting.ts";
import { lightVolumeCache } from "../classes/vrchatDepth/lightVolumes.ts";
import {
  attachDebugBallToCamera,
  toggleDebugBallCameraFollow,
} from "../classes/vrchatDepth/debugCameraAttachment.ts";
import { type ActorId, actorState, PostMan, resolveActorId, System } from "../submodules/stageforge/mod.ts";
import { setLocalParticipantName } from "../classes/sharedScene/displayDelegate.ts";
import { getPetplayLogger, initLogging, logNotice } from "../classes/logging.ts";
import { LowFpsWatch } from "../classes/lowFpsWatch.ts";

initLogging({ actor: "webxr" });
const log = getPetplayLogger("webxr");
const overlayLog = getPetplayLogger(["webxr", "overlay"]);
const perfLog = getPetplayLogger(["webxr", "perf"]);
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import * as THREE from "three";
import { selectActiveControllerIndex } from "../classes/openVrControllerSelection.ts";
import { OpenVrControllerTipPoseResolver } from "../classes/openVrControllerTipPose.ts";
import {
  getFollowReleaseActors,
  setControllerDeviceFrameResolver,
  setFollowReleaseSender,
  setFollowStartSender,
  settleFollowRelease,
} from "../classes/environment/controllerDeviceFrames.ts";
import { wait } from "../classes/utils.ts";
import { getDisplayMouseDiagnostics } from "../classes/environment/displayInstance/mouse.ts";
import { OpenVrOverlayTexture } from "../classes/openVrOverlayTexture.ts";
import { OpenVrProjectionOverlays } from "../classes/openVrProjectionOverlays.ts";
import { playspaceFrame } from "../classes/playspaceFrame.ts";
import { isPlayspaceEventReason } from "../classes/openVrRuntime.ts";
import {
  playspaceMovedRecently,
  reanchorPlayspaceFrame,
  resetPlayspaceIfDirty,
} from "../classes/playspaceMover.ts";
import { configureInputFocusOverlays } from "../classes/inputFocusOverlays.ts";
import {
  getControllerModel,
  getLaserOffset,
  laserOffsetMatrix,
  setLaserControllerModel,
  subscribeLaserOffsets,
} from "../classes/environment/laserOffset.ts";
import { controllerGripOffset } from "../classes/environment/controllerGripOffset.ts";
import { type CaptureChoice, setCaptureChoice } from "../classes/environment/captureChoice.ts";
import { isDesktopDrivenModel } from "../classes/environment/desktopDriven.ts";
import { isPhoneView } from "../classes/phoneView.ts";
import {
  closeRaylibAudio,
  CUE_SAMPLE_RATE,
  encodeWav,
} from "../classes/environment/raylibAudioContext.ts";
import {
  mixRecording,
  startAudioRecording,
  stopAudioRecording,
} from "../classes/environment/audioRecording.ts";
import { releaseWindowsSyntheticDisplayMouseState } from "../classes/environment/displayInstance/mouse.ts";
import { releaseWindowsSyntheticKeyboardState } from "../classes/environment/keyboard/win32SystemKeyboard.ts";
import type { CompositorFrameTiming } from "../classes/openVrOverlayFramePacing.ts";
import { WEBXR_CRASH_ON_DROP_WARMUP_FRAMES } from "../classes/webxrCrashOnDrop.ts";
import { getCrashOnDroppedFrameMode, WebXRHost } from "../classes/webxrhost.ts";
import {
  type OpenVrHmdEmulationPose,
  type OpenVrOverlayFramePacer,
  tryCreateOpenVrOverlayFramePacer,
} from "../classes/openVrOverlayFramePacing.ts";
import type { WebXROverlayGl } from "../classes/webxrOverlayGl.ts";
import {
  getRaylibNativeEyeSize,
  type NativeOpenVrRaylibDebugFrame,
  setHeadsetEyeSize,
  WebXROverlayRaylib,
} from "../classes/webxrOverlayRaylib.ts";
import {
  OverlayAssetCache,
  OverlaySceneCredit,
  type SceneDelivery,
} from "../classes/overlaySceneDelivery.ts";
import { OVERLAY_SCENE_WIRE_FORMAT, OverlaySceneWireEncoder } from "../classes/overlaySceneWire.ts";
import { fingerprintScene } from "../classes/overlaySceneFingerprint.ts";
import { FpsCounter } from "../classes/fpsCounter.ts";
import { formatFrameStability, FrameStabilityTracker } from "../classes/frameStability.ts";
import { IntervalMetric, type IntervalMetricSample } from "../classes/intervalMetric.ts";
import type { RaylibOverlayFrameAckPayload } from "../classes/raylibOverlayAckPayload.ts";
import {
  getSceneBackgroundColor,
  type WebXRRaythreeRenderPayload,
  WebXRRaythreeSceneBridge,
  withoutVrcCameraHelpers,
} from "../classes/webxrRaythreeScene.ts";
import type { AssetBatch } from "../submodules/raythree/src/ir.ts";
import { getKeyboardLocaleInfo } from "../classes/environment/keyboard/keyboardLocale.ts";
import { claimWebXrOverlayKeys } from "../classes/webXrOverlayKeyClaim.ts";
import {
  clearWorldOrigin,
  setWorldOriginFromHmdMatrix34,
  isWorldOriginKnown,
  getWorldOriginMatrixElements,
  setWorldOriginRefresh,
} from "../classes/webxrShadowScene.ts";
import { blocksWholeGame, gameInputBlocking } from "../classes/environment/gameInputBlocking.ts";
import {
  clearKeyboardFocus,
  captureKeyboard,
  keyboardFocusOwner,
  typeLikeSceneKeyboard,
} from "../classes/environment/keyboard/keyboardFocus.ts";
import { isInputEvent, toKeyboardLogicEvent } from "../rdp/classes/input/inputEvent.ts";
import {
  evaluateWorldOriginMotion,
  transformToHmdMatrix34,
  type RendererWorldOrigin,
  type WorldOriginMotion,
} from "../classes/worldOrigin.ts";
import {
  type Matrix34Tuple,
  setVrcCameraDebugPose,
  setVrcCameraLookAtTargetEstimate,
  setVrcCameraOriginEstimate,
  setVrcLegacyOriginDebugMatrix,
  type Vec3Tuple,
  type VrcCameraDebugPose,
} from "../classes/vrcCameraDebugState.ts";
import { type TrackedPose, VrcCameraTracker } from "../classes/vrcCameraCalibration.ts";
import { createVrcCameraWorkerSolver } from "../classes/vrcCameraSolver.ts";
import {
  type VrcCameraLayerStatus,
  vrcCameraStore,
} from "../classes/environment/vrcCameraStore.ts";
import { captureDenoCpuProfile } from "../classes/denoCpuProfile.ts";
import {
  getSettings,
  isSettingKey,
  loadSettings,
  setSetting,
  type SettingKey,
  type Settings,
  subscribeSettings,
} from "../classes/settings.ts";
import {
  applyExternalSettingsOpen,
  isSettingsWindowOpen,
  setExternalSettingsHandler,
  setSettingsWindowOpen,
  type SettingsHeadPose,
} from "../classes/environment/settingsWindowStore.ts";
import { setExternalWristMenuActive } from "../classes/environment/wristMenu/logic.tsx";
import {
  requestLayoutRecenter,
  setWindowLayerVisible,
} from "../classes/environment/windowLayerMode.ts";
import { setToolEditMode } from "../classes/environment/toolEditMode.ts";
import type { ArbiterHand } from "../classes/overlayRayArbiter.ts";
import {
  setExternalRayFocus,
  setOtherActorBehind,
} from "../classes/environment/externalRayFocus.ts";
import { takenHandButtons } from "../classes/environment/handButtons.ts";
import { isHandGrabbing } from "../classes/environment/oneHandScale.ts";
import { setSplitUiHooks } from "../classes/splitUiTestHooks.ts";
import type { RayFocusMessage } from "../classes/uiActorHost.ts";
import type { OpenXrInput } from "../classes/openXrOverlaySession.ts";
import {
  type RendererPicture,
  rendererShows,
  setPictureSource,
} from "../classes/pictureShown.ts";
import type { HapticHand, HapticPulse } from "../classes/environment/haptics.ts";
import { pushToast, setToastForwarder, type ToastInput } from "../classes/environment/toastStore.ts";
import {
  addWorkspaceLayoutOutput,
  assignWorkspaceLayoutOutput,
  getWorkspaceLayoutSnapshot,
  loadLayoutSlot,
  saveLayoutSlot,
  subscribeWorkspaceLayout,
} from "../classes/environment/workspaceLayoutStore.ts";
import { type BatteryReadings, batteryStore } from "../classes/environment/batteryStore.ts";
import { readOpenVrBatteries } from "../classes/openVrBattery.ts";
import { OpenVrDeviceIconResolver } from "../classes/openVrDeviceIcons.ts";
import {
  alignHead,
  AlignmentFilter,
  applyWorldToTracking,
  cameraWorldPose,
  fovYDeg as vrcDepthFovYDeg,
  headWorldPose,
  PoseHistory,
  unprojectDepth,
} from "../classes/vrchatDepth/sync.ts";
import {
  decodeBytesBase64,
  payloadDepth,
  type VrcDepthFramePayload,
} from "../classes/vrchatDepth/wire.ts";
import { VoxelMap } from "../classes/vrchatDepth/voxelMap.ts";
import { HeadsetDepthSource } from "../classes/vrchatDepth/headsetDepthSource.ts";
import { type DepthFrameHeader, FLAG_DEPTH_CAMERA } from "../classes/vrchatDepth/format.ts";
import type { DepthForegroundBlock } from "../classes/vrchatDepth/foreground.ts";
import type { VrcDepthDebugFrame } from "../classes/vrchatDepth/debugView.ts";
import { vrcDepthDebugStore } from "../classes/environment/vrcDepthDebugStore.ts";
import {
  activeSceneStream,
  sceneStreamIsWatched,
  type StreamedFeed,
  startSceneStreamFromEnv,
} from "../classes/sceneStreamServer.ts";
import { pollHeadsetLens } from "../classes/headsetLens.ts";

// Re-run for each new actor worker, including hot reload without a process restart.
initializeLinuxScheduling();
// Browser scene stream (markdown/scene-stream), when PETPLAY_SCENE_STREAM_PORT is set.
startSceneStreamFromEnv();

const WEBXR_SHUTDOWN_TIMEOUT_MS = 2_000;

function readPositiveProfileNumber(name: string, fallback: number): number {
  const raw = Deno.args.find((arg) => arg.startsWith(`--${name}=`))?.split("=", 2)[1];
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Present the eyes as projection overlays the compositor reprojects, instead of the head-locked
 * stereo panorama. Live-switchable through `state.raylibProjectionOverlayEnabled`.
 */
const raylibProjectionOverlayDefault = Deno.args.includes("--webxr-projection-overlay");

/**
 * Pace the Raylib overlay on `IVROverlay::WaitFrameSync` (as WayVR does) instead of spinning
 * on the vsync index.
 */
const raylibOverlayFrameSync = Deno.args.includes("--webxr-overlay-frame-sync");

const raylibMaxFps = Math.min(
  240,
  readPositiveProfileNumber("webxr-raylib-max-fps", 0),
);

const webxrCpuProfilePath = Deno.args.find((arg) => arg.startsWith("--webxr-cpu-profile="))?.split(
  "=",
  2,
)[1];
if (webxrCpuProfilePath) {
  void captureDenoCpuProfile({
    path: webxrCpuProfilePath,
    delayMs: readPositiveProfileNumber("webxr-cpu-profile-delay-ms", 15_000),
    durationMs: readPositiveProfileNumber("webxr-cpu-profile-duration-ms", 15_000),
    log: (message) => log.info("{message}", { message }),
  }).catch((error) => {
    log.error("CPU profile failed: {error}", { error: String(error) });
  });
}

async function waitForWebXrShutdown(
  label: string,
  promise: Promise<unknown>,
): Promise<boolean> {
  try {
    return await Promise.race([
      promise.then(() => true),
      wait(WEBXR_SHUTDOWN_TIMEOUT_MS).then(() => false),
    ]);
  } catch (error) {
    log.warning("{label} shutdown failed: {error}", { label, error });
    return false;
  }
}

function getWebxrFrameLogsEnabled(): boolean {
  const raw = Deno.args.find((a) => a.startsWith("--webxr-frame-logs"));
  if (raw == null) {
    return false;
  }
  const v = raw.split("=", 2)[1]?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

function getNativeRaylibOpenVrDebugEnabled(): boolean {
  const raw = Deno.args.find((a) => a.startsWith("--webxr-native-raylib-debug"));
  if (raw == null) {
    return false;
  }
  const v = raw.split("=", 2)[1]?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

function getNativeRaylibOpenVrDebugWithHostEnabled(): boolean {
  const raw = Deno.args.find((a) => a.startsWith("--webxr-native-raylib-debug-with-host"));
  if (raw == null) {
    return false;
  }
  const v = raw.split("=", 2)[1]?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

function getDisableHostOpenVrInputEnabled(): boolean {
  const raw = Deno.args.find((a) => a.startsWith("--webxr-disable-host-openvr-input"));
  if (raw == null) {
    return false;
  }
  const v = raw.split("=", 2)[1]?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

function getRaylibBypassRaythreeEnabled(): boolean {
  const raw = Deno.args.find((a) => a.startsWith("--webxr-raylib-bypass-raythree"));
  if (raw == null) {
    return false;
  }
  const v = raw.split("=", 2)[1]?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

function getRaylibOpenVrPacedRaythreeEnabled(defaultValue = false): boolean {
  const raw = Deno.args.find((a) => a.startsWith("--webxr-raylib-openvr-paced-raythree"));
  if (raw == null) {
    return defaultValue;
  }
  const v = raw.split("=", 2)[1]?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

type SupportedSessionMode = "immersive-vr" | "immersive-ar";
export type OverlayRenderMode = "webgpu" | "raylib" | "both";

type StartWebXRPayload = {
  /** Present through, and track with, an OpenXR overlay session (`openXrRenderOwner.ts`). */
  openXr?: boolean;
  /** Experimental render/present child process; defaults to the legacy in-worker renderer. */
  decoupledRenderer?: boolean;
  width?: number;
  height?: number;
  title?: string;
  debugWindow?: boolean;
  overlayPointer?: number | bigint | null;
  vrSystemPointer?: number | bigint | null;
  wristMenuActor?: string | null;
  mainActor?: string | null;
  displayOverlayHostActor?: string | null;
  desktopInputActor?: string | null;
  peersActor?: string | null;
  sessionMode?: SupportedSessionMode;
  alpha?: boolean;
  overlayKey?: string;
  overlayName?: string;
  overlayWidthInMeters?: number;
  overlayDistance?: number;
  overlayRenderMode?: OverlayRenderMode;
  nativeRaylibDebug?: boolean;
  nativeRaylibDebugWithHost?: boolean;
  disableHostOpenVrInput?: boolean;
  raylibBypassRaythree?: boolean;
  raylibOpenVrPacedRaythree?: boolean;
  desktopViewControlEnabled?: boolean;
  /** With OpenXR: the hmd actor, which its renderer feeds. */
  hmdActor?: string | null;
  /** `GETHMDDISPLAYFREQUENCY` from the hmd actor (OpenVR `Prop_DisplayFrequency_Float`). */
  hmdDisplayFrequencyHz?: number | null;
  /** `GETCOMPOSITORPTR` from the OpenVR actor; optional for Aardvark-style overlay display pacing. */
  vrCompositorPointer?: bigint | null;
  /** `GETINPUTPTR` from the OpenVR actor; enables DirectOpenVrInputSource trigger/grab reads. */
  vrInputPointer?: number | bigint | null;
  vrRenderModelsPointer?: number | bigint | null;
  vrResourcesPointer?: number | bigint | null;
  /** `GETCHAPERONESETUPPTR`; enables playspace drag (`classes/playspaceMover.ts`). */
  vrChaperoneSetupPointer?: number | bigint | null;
};

type DesktopViewOffsetPayload = {
  offset?: Vec3Tuple;
  enabled?: boolean;
};


type OverlayConfig = {
  overlayPointer: number | bigint;
  overlayKey?: string;
  overlayName?: string;
  overlayWidthInMeters?: number;
  overlayDistance?: number;
  overlayMode?: "quad" | "stereo-panorama";
  sortOrder?: number;
  attachToHmd?: boolean;
  /** Overlay keys owned by dead instances; swept when this overlay is created. */
  staleKeys?: string[];
};

const state = actorState({
  passthroughKey: parsePassthroughKey(
    Deno.args.find((arg) => arg.startsWith("--webxr-passthrough-key="))?.split("=", 2)[1] ?? null,
  ),
  name: "webxr",
  mainActor: null as string | null,
  host: null as WebXRHost | null,
  startup: null as Promise<void> | null,
  webGpuOverlay: null as OpenVrOverlayTexture | null,
  webGpuOverlayGl: null as WebXROverlayGl | null,
  raylibOverlay: null as OpenVrOverlayTexture | null,
  /** The per-eye projection overlays, while `raylibProjectionOverlayEnabled`. */
  raylibProjectionOverlays: null as OpenVrProjectionOverlays | null,
  raylibProjectionOverlayEnabled: raylibProjectionOverlayDefault,
  nativePanelsEnabled: false,
  lastNativeOverlayError: null as string | null,
  /**
   * Per projection present: [ms since vsync, vsyncs elapsed since this frame was paced,
   * display frame index, compositor frame index (or -1 without the timing probe)]. A ring
   * of the last 2000, for checking where presents land against the compositor's latch.
   */
  raylibPresentPhase: [] as [number, number, number, number][],
  /**
   * When projection presents may land, in ms after the vsync the frame was paced on. The
   * compositor latches overlay state ~7 ms into each frame for the next vsync
   * (`GetFrameTiming().m_flCompositorUpdateStartMs`), and the full sim+render frame cannot
   * finish before this frame's latch. So every present aims between this frame's latch and the
   * next one, and is shown two vsyncs after pacing — the same for every frame, so the pose
   * prediction (`raylibPresentDisplayFrames`) is always right. Early frames wait for `minMs`; a
   * frame past `maxMs` is not presented at all (`raylibPresentDropped`) and the compositor keeps
   * reprojecting the last one, where a late present would pair its texture with the wrong pose.
   */
  // Measured at 75 Hz with VRChat running, in this clock: the compositor's update starts
  // 4.2-7.3 ms after vsync and `WaitFrameSync` (its "top of frame") returns 6.9-9.3 ms (max
  // 10.8). So: after this frame's sync, before the next frame's earliest update (13.3 + 4.2).
  raylibPresentWindow: { minMs: 11, maxMs: 17 },
  /** Vsyncs after pacing a windowed present is displayed; poses are predicted to it. */
  raylibPresentDisplayFrames: 2,
  raylibPresentDropped: 0,
  /**
   * Present each frame one iteration later: the next iteration presents it in its window right
   * after the sim, before rendering its own frame, so only the sim must finish by the window and
   * rendering gets the rest of the frame. One more vsync of latency, predicted for.
   */
  raylibPresentPipelined: true,
  /** The rendered frame waiting for the next iteration's window (pipelined mode). */
  raylibPendingProjectionFrame: null as
    | { frame: ProjectionFrameMatrices; textures: { left: number; right: number } }
    | null,
  /** Left texture of the last presented frame: the pair the compositor may be reading. */
  raylibShownProjectionTexture: -1,
  /** Per frame: [ms after its vsync the pace returned, ms after it the render finished] (last 2000). */
  raylibFrameStartPhase: [] as [number, number][],
  /** Pace on `IVROverlay::WaitFrameSync` (live-switchable; starts from `--webxr-overlay-frame-sync`). */
  raylibOverlayFrameSyncLive: raylibOverlayFrameSync,
  /** Sample `IVRCompositor::GetFrameTiming` once per frame into `compositorTimings` (last 600). */
  compositorTimingProbe: false,
  compositorTimings: [] as CompositorFrameTiming[],
  raylibOverlayRaylib: null as WebXROverlayRaylib | null,
  nativeRaylibDebug: false,
  nativeRaylibDebugWithHost: false,
  nativeRaylibPacer: null as OpenVrOverlayFramePacer | null,
  nativeRaylibVrSystem: null as OpenVR.IVRSystem | null,
  deviceIconResolver: null as OpenVrDeviceIconResolver | null,
  controllerTipPoseResolver: null as OpenVrControllerTipPoseResolver | null,
  nativeRaylibLeftControllerIndex: null as number | null,
  nativeRaylibRightControllerIndex: null as number | null,
  nativeRaylibDebugTraceFirstFrame: false,
  disableHostOpenVrInput: false,
  raylibBypassRaythree: false,
  raylibBypassRaythreeLogged: false,
  raylibOpenVrPacedRaythree: false,
  raylibOpenVrPacedRaythreeLogged: false,
  raylibShadowNoSourceLogged: false,
  raylibShadowNoSceneLogged: false,
  raylibOpenVrPacedLastStatusLogAt: 0,
  raylibLastRenderedAt: 0,
  webGpuOverlayConfig: null as OverlayConfig | null,
  raylibOverlayConfig: null as OverlayConfig | null,
  overlayRenderMode: "raylib" as OverlayRenderMode,
  overlayLoop: null as Promise<void> | null,
  overlayRunning: false,
  /**
   * `stopWebXR` is tearing the stack down (hot reload, watchdog restart, shutdown). The overlay
   * loop stops before the overlay is cleaned up, which is what main's supervisor reads as a
   * killed SteamVR; this tells it apart.
   */
  stopping: false,
  lastUploadedHostFrameCount: -1,
  /** Host frame last extracted for views when no OpenVR overlay exists (`--novr`). */
  lastViewOnlyHostFrameCount: -1,
  uploadedFrames: 0,
  waitLogCounter: 0,
  overlayFpsCounter: new FpsCounter(),
  frameLogsEnabled: false,
  lastOverlayFpsLogAt: 0,
  lastPerfLogAt: 0,
  uploadMetric: new IntervalMetric(),
  presentMetric: new IntervalMetric(),
  frameMetric: new IntervalMetric(),
  /** Full `buildPayload` (sum of raythree parts + small glue). */
  raythreeExtractMetric: new IntervalMetric(),
  raythreeSceneMatrixMetric: new IntervalMetric(),
  raythreeLeftEyeMetric: new IntervalMetric(),
  raythreeRightEyeMetric: new IntervalMetric(),
  raythreeUiMetric: new IntervalMetric(),
  /** `captureShadowFrame` + `getRaythreeSceneContext` in webxr worker. */
  raylibHostPrepMetric: new IntervalMetric(),
  frameStability: new FrameStabilityTracker(),
  /** Full in-process Raylib overlay handler until after `SetOverlayTexture`. */
  raylibOvrHandlerMetric: new IntervalMetric(),
  /** `WebXROverlayRaylib.renderRaythreeFrame` in the webxr worker. */
  raylibOvrRenderMetric: new IntervalMetric(),
  /** `setTextureHandle` + `SetOverlayTexture` in the webxr worker (excludes raylib compositor). */
  raylibOvrOpenvrMetric: new IntervalMetric(),
  raylibOvrEyeLeftMetric: new IntervalMetric(),
  raylibOvrEyeRightMetric: new IntervalMetric(),
  /** Left eye `renderExtraction` phases (see `RaylibOverlayFrameAckPayload`). */
  raylibOvrEyeLSyncMetric: new IntervalMetric(),
  raylibOvrEyeLPrepMetric: new IntervalMetric(),
  raylibOvrEyeLOpaqueMetric: new IntervalMetric(),
  raylibOvrEyeLXparentMetric: new IntervalMetric(),
  raylibOvrEyeLUiMetric: new IntervalMetric(),
  raylibOvrEyeLUiSortMetric: new IntervalMetric(),
  raylibOvrEyeLUiPanMetric: new IntervalMetric(),
  raylibOvrEyeLUiTxtMetric: new IntervalMetric(),
  raylibOvrEyeLEndMetric: new IntervalMetric(),
  raylibOvrEyeRSyncMetric: new IntervalMetric(),
  raylibOvrEyeRPrepMetric: new IntervalMetric(),
  raylibOvrEyeROpaqueMetric: new IntervalMetric(),
  raylibOvrEyeRXparentMetric: new IntervalMetric(),
  raylibOvrEyeRUiMetric: new IntervalMetric(),
  raylibOvrEyeRUiSortMetric: new IntervalMetric(),
  raylibOvrEyeRUiPanMetric: new IntervalMetric(),
  raylibOvrEyeRUiTxtMetric: new IntervalMetric(),
  raylibOvrEyeREndMetric: new IntervalMetric(),
  raylibOvrCombineMetric: new IntervalMetric(),
  /** Overlay `syncAssets` only (both eyes). */
  raylibOvrSyncMetric: new IntervalMetric(),
  /** Overlay `renderFrame` / `DrawMesh` only (both eyes). */
  raylibOvrDrawMetric: new IntervalMetric(),
  /** Sum of `assets.geometries.length` L+R; use max≫0 to spot per-frame re-upload. */
  raylibOvrBatchGeoMetric: new IntervalMetric(),
  raylibOvrBatchMatMetric: new IntervalMetric(),
  /** Uikit panel/text counts from the Raylib snapshot (same for both eyes). */
  raylibOvrUiPanelCountMetric: new IntervalMetric(),
  raylibOvrUiTextCountMetric: new IntervalMetric(),
  raylibOvrUiPanelDrawnMetric: new IntervalMetric(),
  raylibOvrUiTextDrawnMetric: new IntervalMetric(),
  /** OpenVR HMD nominal Hz (for fps log context; from `hmd` actor). */
  nominalHmdDisplayHz: null as number | null,
  raythreeSceneBridge: new WebXRRaythreeSceneBridge(),
  lastStartPayload: null as StartWebXRPayload | null,
  decoupledRenderer: false,
  renderOwner: null as string | null,
  /** A playtest's stand-in ray arbiter (`classes/splitUiTestHooks.ts`), used over `renderOwner`. */
  rayArbiter: null as string | null,
  settingsUiActor: null as string | null,
  chromeUiActor: null as string | null,
  displayOverlayHostActor: null as string | null,
  renderOwnerStatus: null as unknown,
  desktopSuppressedForProjection: false,
  /**
   * Extra renderers of this scene, keyed by actor id (see [desktopView](desktopView.ts)):
   * each gets the same IR payload the in-worker raylib overlay rasterizes, and
   * draws it in its own process at its own rate.
   */
  views: new Map<string, WebXrViewChannel>(),
  desktopViewControlAllowed: false,
  desktopViewControlEnabled: false,
  desktopViewOffset: [0, 0, 0] as Vec3Tuple,
});

/** VRChat's origin, in Standing: it follows the game world through a playspace drag. */
let standingWorldOrigin: Matrix34Tuple | null = null;
/**
 * While the user moves in VRChat, the origin actor's motion model: the origin is evaluated from it
 * at frame time (`setWorldOriginRefresh`), so content moves every frame rather than stepping with
 * the ~60 Hz updates. Null while room-locked.
 */
let worldOriginMotion: WorldOriginMotion | null = null;
function forwardWorldOriginToRenderOwner(): void {
  if (!state.renderOwner) return;
  PostMan.PostMessage({
    target: state.renderOwner,
    type: "SETWORLDORIGIN",
    payload: {
      standing: standingWorldOrigin,
      motion: worldOriginMotion,
      standingToPetplay: Array.from(playspaceFrame.standingToPetplay),
    } satisfies RendererWorldOrigin,
  });
}

/**
 * No world origin any more (an avatar without GPS), or its source left (the VRChat mod off, or
 * SteamVR detached): room space again.
 */
function resetWorldOrigin(): void {
  worldOriginActor = null;
  standingWorldOrigin = null;
  worldOriginMotion = null;
  clearWorldOrigin();
  setVrcLegacyOriginDebugMatrix(null);
  forwardWorldOriginToRenderOwner();
  notifyWorldOriginKnown();
}

function applyWorldOrigin(): void {
  if (!standingWorldOrigin) return;
  const matrix = worldOriginMotion
    ? transformToHmdMatrix34(
      evaluateWorldOriginMotion(worldOriginMotion, performance.timeOrigin + performance.now()),
    )
    : standingWorldOrigin.map((row) => [...row]) as Matrix34Tuple;
  playspaceFrame.poseRowsFromStanding(matrix as unknown as number[][]);
  setVrcLegacyOriginDebugMatrix(matrix);
  setWorldOriginFromHmdMatrix34(matrix);
}
playspaceFrame.onStandingChange(() => {
  applyWorldOrigin();
  forwardWorldOriginToRenderOwner();
});

/** The world origin's source (from its `WORLDORIGIN`): it filters VRChat locomotion with the sticks. */
let worldOriginActor: string | null = null;
let lastSticksKey = "";
let lastSticksSentAt = 0;
/**
 * Sends the sticks to the origin actor: VRChat moves the moment they move, ~50 ms before its OSC
 * samples show it. Read from PetPlay's own IVRInput actions, which SteamVR gives an overlay
 * alongside the game without taking focus.
 */
function pushSticksToWorldOrigin(): void {
  const host = state.host;
  if (!worldOriginActor || !host) return;
  const controllers = host.getDirectOpenVrInputSource().getSnapshot().controllers;
  const left = controllers.left?.joystick ?? [0, 0];
  const right = controllers.right?.joystick ?? [0, 0];
  const payload = {
    t: performance.timeOrigin + performance.now(),
    left: [left[0], left[1]] as [number, number],
    right: [right[0], right[1]] as [number, number],
    blocked: {
      left: gameInputBlocking.isBlocked("left"),
      right: gameInputBlocking.isBlocked("right"),
    },
    jump: host.getDirectOpenVrInputSource().isJumpPressed(),
  };
  const key = [...payload.left, ...payload.right].map((x) => Math.round(x * 50)).join() +
    `${payload.blocked.left}${payload.blocked.right}${payload.jump}`;
  if (key === lastSticksKey && payload.t - lastSticksSentAt < 100) return;
  lastSticksKey = key;
  lastSticksSentAt = payload.t;
  PostMan.PostMessage({ target: worldOriginActor as ActorId, type: "STICKS", payload });
}
setInterval(pushSticksToWorldOrigin, 15);

let gameInputBlockSent = { blocked: false, at: 0 };
/**
 * With OpenXR the renderer keeps the controllers from the game while they are on PetPlay UI, which
 * SteamVR does by action set priority. Repeated, as the renderer gives them back without word.
 */
function forwardGameInputBlock(): void {
  const input = state.host?.getDirectOpenVrInputSource();
  const hand = (side: "left" | "right") => ({
    onUi: gameInputBlocking.isBlocked(side),
    inUse: input?.controlsInUse(side) === true,
  });
  const blocked = blocksWholeGame({ left: hand("left"), right: hand("right") });
  const now = performance.now();
  if (blocked === gameInputBlockSent.blocked && (!blocked || now - gameInputBlockSent.at < 1000)) {
    return;
  }
  gameInputBlockSent = { blocked, at: now };
  if (state.renderOwner) {
    PostMan.PostMessage({ target: state.renderOwner, type: "BLOCKGAMEINPUT", payload: blocked });
  }
}

const triggerHeld = { left: false, right: false };
/**
 * A trigger click anywhere but a display takes the keyboard away from the display that had it
 * (a click on a display gives it, in the display's mouse sink).
 */
function watchKeyboardFocusClicks(): void {
  const host = state.host;
  if (!host) return;
  const controllers = host.getDirectOpenVrInputSource().getSnapshot().controllers;
  for (const hand of ["left", "right"] as const) {
    const held = (controllers[hand]?.trigger ?? 0) > 0.5;
    if (held && !triggerHeld[hand] && !gameInputBlocking.isOnDisplay(hand)) clearKeyboardFocus();
    triggerHeld[hand] = held;
  }
}
setInterval(watchKeyboardFocusClicks, 15);

setWorldOriginRefresh(() => {
  if (worldOriginMotion) applyWorldOrigin();
});

new PostMan(
  state,
  {
    // Mods: settings pages through the shell, and mod code loaded into this worker.
    ...webxrModHandlers(() => state.settingsUiActor, () => state.chromeUiActor),
    __INIT__: (_payload: void) => {
      PostMan.setTopic("muffin");
      loadSettings();
      if (state.passthroughKey !== null) setPassthroughKey(state.passthroughKey);
    },
    __CONTACTREMOVED__: (contact: string) => {
      if (contact === worldOriginActor) resetWorldOrigin();
    },
    __SHUTDOWN__: async (payload: { reason?: string } | null | undefined) => {
      const processExit = payload?.reason === "process-exit";
      if (processExit) {
        resetPlayspaceIfDirty();
      }
      await assignInstanceManager(null);
      await stopWebXR(processExit);
    },
    RESETPLAYSPACE: () => resetPlayspaceIfDirty(),
    __HEALTH__: (_payload: unknown) => {
      return getWebXRStatus();
    },
    EVALJS: (payload: { code: string }) => evaluateWebXrJs(payload.code),
    /** Read (or reset) the always-on dropped-frame flight recorder ring buffer. */
    GETFRAMEDROPS: (payload?: { limit?: number; reset?: boolean } | null) => {
      const recorder = state.host?.frameDropRecorder;
      if (!recorder) return null;
      const snapshot = recorder.summary(payload?.limit ?? 32);
      if (payload?.reset) recorder.reset();
      return snapshot;
    },
    /** The display that has the keyboard (clicked or scrolled last), for the lab page. */
    KEYBOARDFOCUS: () => ({ display: keyboardFocusOwner() }),
    DESKTOPM2: async (
      payload: { hand: "left" | "right"; down: boolean },
      message: import("../submodules/stageforge/mod.ts").Message,
    ) => {
      await requireLocalActor(message);
      if (payload.hand !== "left" && payload.hand !== "right") throw Error("Invalid hand");
      const handled = gameInputBlocking.desktopRightButton(payload.hand, payload.down === true);
      if (payload.down && !handled) clearKeyboardFocus();
      return { handled };
    },
    /**
     * Keys from an outside keyboard (the lab page, through its bridge), typed into the desktop the
     * VR keyboard would type into. Presses only while a display has the keyboard; releases always,
     * so nothing stays held after focus moves away.
     */
    DESKTOPKEYS: async (
      payload: { events?: unknown[] },
      message: import("../submodules/stageforge/mod.ts").Message,
    ) => {
      await requireLocalActor(message);
      const focused = keyboardFocusOwner() != null;
      let typed = 0;
      for (const event of (payload?.events ?? []).slice(0, 64)) {
        if (!isInputEvent(event) || event.t !== "key" || event.down === undefined) continue;
        if (event.down && !focused) continue;
        if (typeLikeSceneKeyboard(toKeyboardLogicEvent(event))) typed++;
      }
      return { focused, typed };
    },
    ASSIGN_INSTANCE_MANAGER: async (id: ActorId | null, message: import("../submodules/stageforge/mod.ts").Message) => {
      await requireLocalActor(message);
      await assignInstanceManager(id);
      return true;
    },
    INSTANCE_MANAGER: () => instanceManagerActor(),
    /** Feeds the scene stream's page receives by itself (`petplay/remoteComputers.ts`). */
    SETSTREAMFEEDS: async (
      feeds: Record<string, StreamedFeed>,
      message: import("../submodules/stageforge/mod.ts").Message,
    ) => {
      await requireLocalActor(message);
      activeSceneStream()?.setRemoteFeeds(feeds);
      return true;
    },
    /** `true` takes our displays out of the instance, `false` publishes them anew (peers' cut-off). */
    WITHHOLD_SHARED: async (withhold: boolean, message: import("../submodules/stageforge/mod.ts").Message) => {
      await requireLocalActor(message);
      withholdOwnedDisplays(withhold === true);
      return true;
    },
    ASSIGN_INSTANCE_SOURCE: async (id: ActorId | null, message: import("../submodules/stageforge/mod.ts").Message) => { await requireLocalActor(message); assignInstanceSource(id); return true; },
    SHARED_SCENE_STATUS: () => ({ ...sharedSceneSession(), originKnown: isWorldOriginKnown(), origin: Array.from(getWorldOriginMatrixElements()), displays: remoteDisplayEntries().map(entry => ({ object: entry.object, error: entry.error, connected: !!entry.display })) }),
    INSTANCE_OBJECTS: (
      update: InstanceObjectsUpdate,
      message: import("../submodules/stageforge/mod.ts").Message,
    ) => receiveInstanceObjects(update, message.address.fm),
    GETSETTINGS: (_payload: unknown) => getSettings(),
    SETPASSTHROUGHKEY: (payload: { color: string | null }) => {
      state.passthroughKey = setPassthroughKey(payload?.color);
      return { color: state.passthroughKey };
    },
    /** Show a toast in the headset (other actors' status, e.g. capture lost). */
    TOAST: (payload: ToastInput) => {
      pushToast(payload);
    },
    /** What the user picked to capture, from the overlay host. */
    CAPTURECHOICE: (payload: CaptureChoice | null) => setCaptureChoice(payload ?? {}),
    /** Notes the sounds that play until it is off, then writes them as a WAV (`recording.ts`). */
    RECORDAUDIO: async (
      payload: { on: boolean; path?: string; startedAt?: number; seconds?: number },
    ) => {
      if (payload.on) return startAudioRecording();
      const sounds = stopAudioRecording();
      if (payload.path == null || payload.startedAt == null || payload.seconds == null) return;
      const mix = mixRecording(sounds, payload.startedAt, payload.seconds, CUE_SAMPLE_RATE);
      await Deno.writeFile(payload.path, encodeWav(mix, 2));
    },
    SETSETTING: (payload: { key: string; value: unknown }) => {
      if (!isSettingKey(payload.key)) throw new Error(`unknown setting "${payload.key}"`);
      setSetting(payload.key, payload.value as never);
      return getSettings();
    },
    __SNAPSHOT__: (_payload: unknown) => {
      return {
        sceneSources: sceneSources.snapshot(),
        started: state.startup != null || state.host != null,
        startPayload: state.lastStartPayload,
        passthroughKey: getPassthroughKey(),
        desktopViewControlAllowed: state.desktopViewControlAllowed,
        desktopViewControlEnabled: state.desktopViewControlEnabled,
        desktopViewOffset: state.desktopViewOffset,
        // Handed over once, at launch: without them nothing can be shared in the instance.
        instanceManager: sharedSceneSession().manager,
        instanceSource: sharedSceneSession().source,
        depthScan: {
          cellSize: vrcDepth.scan.cellSize,
          cells: [...vrcDepth.scan.cells],
          enabled: vrcDepth.scanEnabled,
          mesh: vrcDepthDebugStore.enabled(),
        },
      };
    },
    __RESTORE__: (
      payload: {
        started?: boolean;
        sceneSources?: SceneSourceRequest[];
        passthroughKey?: string | null;
        startPayload?: StartWebXRPayload | null;
        desktopViewControlAllowed?: boolean;
        desktopViewControlEnabled?: boolean;
        desktopViewOffset?: Vec3Tuple;
        instanceManager?: ActorId | null;
        instanceSource?: ActorId | null;
        depthScan?: {
          cellSize: number;
          cells: [number, import("../classes/vrchatDepth/voxelMap.ts").VoxelCell][];
          enabled: boolean;
          mesh: boolean;
        };
      } | null,
    ) => {
      if (payload?.passthroughKey !== undefined) {
        state.passthroughKey = setPassthroughKey(payload.passthroughKey);
      }
      if (payload?.depthScan) {
        vrcDepth.scan.cellSize = payload.depthScan.cellSize;
        for (const [key, cell] of payload.depthScan.cells) vrcDepth.scan.cells.set(key, cell);
        vrcDepth.scan.revision++;
        vrcDepth.scanEnabled = payload.depthScan.enabled;
        vrcDepthDebugStore.setEnabled(payload.depthScan.mesh);
      }
      state.desktopViewControlAllowed = payload?.desktopViewControlAllowed ??
        false;
      state.desktopViewControlEnabled = state.desktopViewControlAllowed &&
        (payload?.desktopViewControlEnabled ?? false);
      state.desktopViewOffset = payload?.desktopViewOffset ?? [0, 0, 0];
      sceneSources.restore(payload?.sceneSources);
      if (payload?.instanceSource) assignInstanceSource(payload.instanceSource);
      if (payload?.instanceManager) {
        void assignInstanceManager(payload.instanceManager).catch((error) =>
          console.error("[shared-scene] instance manager after a reload:", error)
        );
      }
      if (payload?.started !== true) {
        return true;
      }
      setTimeout(() => {
        PostMan.PostMessage({
          target: state.id,
          type: "STARTWEBXR",
          payload: payload.startPayload ?? null,
        });
        // Tell modManager the shell reloaded so running mods re-register pages, overlays, and wrist buttons.
        void PostMan.find("mod_manager").then((mm) => {
          if (mm) {
            PostMan.PostMessage({
              target: mm,
              type: "SHELLREADY",
              payload: { shell: state.id },
            });
          }
        });
      }, 0);
      return true;
    },
    STARTWEBXR: (payload: StartWebXRPayload | null) => {
      state.lastStartPayload = payload ?? null;
      state.mainActor = payload?.mainActor ?? state.mainActor;
      if (state.mainActor) {
        PostMan.PostMessage({
          target: state.mainActor,
          type: "VRCCAMERAVIEWSTATUS",
          payload: null,
        });
      }
      state.decoupledRenderer = payload?.decoupledRenderer ?? (
        Deno.args.some((arg) =>
          arg === "--webxr-decoupled-renderer=0" || arg === "--no-webxr-decoupled-renderer"
        )
          ? false
          : Deno.args.some((arg) =>
              arg === "--webxr-decoupled-renderer" || arg === "--webxr-decoupled-renderer=1"
            ) || Deno.build.os === "linux" || Deno.build.os === "windows"
      );
      state.desktopViewControlAllowed = payload?.desktopViewControlEnabled ??
        false;
      // A registered IR view may have asked for camera control; its grant has to
      // survive the STARTWEBXR policy reset above (attach/detach restarts this).
      if (hasViewCameraControl()) {
        state.desktopViewControlAllowed = true;
      }
      state.desktopViewControlEnabled = state.desktopViewControlAllowed;
      if (!state.desktopViewControlEnabled) {
        state.desktopViewOffset = [0, 0, 0];
      }
      if (!state.host) {
        state.host = new WebXRHost();
        // The IVRSystem may already exist (pacer init runs first on some paths).
        applyOpenVrEyeGeometry();
      }
      state.host.setDesktopViewControlEnabled(state.desktopViewControlEnabled);
      state.host.setDesktopViewOffset(state.desktopViewOffset);
      state.overlayRenderMode = payload?.overlayRenderMode ?? "raylib";
      state.nominalHmdDisplayHz = payload?.hmdDisplayFrequencyHz ?? null;
      state.frameLogsEnabled = getWebxrFrameLogsEnabled();
      state.nativeRaylibDebug = payload?.nativeRaylibDebug ??
        getNativeRaylibOpenVrDebugEnabled();
      state.nativeRaylibDebugWithHost = payload?.nativeRaylibDebugWithHost ??
        getNativeRaylibOpenVrDebugWithHostEnabled();
      state.disableHostOpenVrInput = payload?.disableHostOpenVrInput ??
        getDisableHostOpenVrInputEnabled();
      state.raylibBypassRaythree = payload?.raylibBypassRaythree ??
        getRaylibBypassRaythreeEnabled();
      state.raylibOpenVrPacedRaythree = payload?.raylibOpenVrPacedRaythree ??
        getRaylibOpenVrPacedRaythreeEnabled(
          state.overlayRenderMode === "raylib",
        );
      if (!state.startup) {
        state.startup = (async () => {
          await initializeOverlay(payload ?? null);
          if (state.nativeRaylibDebug) {
            initializeNativeRaylibDebug(payload ?? null);
            overlayLog.info(
              state.nativeRaylibDebugWithHost
                ? "native Raylib/OpenVR debug mode (WebXRHost also running; host OpenVR pacer disabled)"
                : "native Raylib/OpenVR debug mode (skipping WebXRHost)",
            );
            state.nativeRaylibDebugTraceFirstFrame = true;
            if (hasAnyOverlayMode() && !state.overlayLoop) {
              state.overlayRunning = true;
              await wait(0);
              state.overlayLoop = pumpOverlayFrames().finally(() => {
                state.overlayLoop = null;
              });
              startPresentationWatch();
            }
            if (!state.nativeRaylibDebugWithHost) {
              while (state.overlayRunning) {
                await wait(16);
              }
              return;
            }
          }
          if (hasAnyOverlayMode() && !state.overlayLoop) {
            state.overlayRunning = true;
            state.overlayLoop = pumpOverlayFrames().finally(() => {
              state.overlayLoop = null;
            });
            startPresentationWatch();
          }
          if (
            includesRaylibOverlay(payload?.overlayRenderMode ?? "raylib") &&
            payload?.vrSystemPointer
          ) {
            initializeRaylibOpenVrPacer(payload ?? null, "raylib overlay");
          }
          const overlayMode = payload?.overlayRenderMode ?? "raylib";
          let onBeforeExternalControllerApply: (() => void) | undefined;
          // With OpenXR the render owner sends the poses (`OPENXRINPUT`).
          if (state.decoupledRenderer && !payload?.openXr) {
            onBeforeExternalControllerApply = () => {
              state.nativeRaylibPacer?.paceToDisplayAndRefreshPoses();
              const left = getNativeRaylibControllerSelection(
                OpenVR.TrackedControllerRole.TrackedControllerRole_LeftHand,
              );
              const right = getNativeRaylibControllerSelection(
                OpenVR.TrackedControllerRole.TrackedControllerRole_RightHand,
              );
              state.host?.updateDirectOpenVrInputs(
                state.nativeRaylibPacer?.getCachedHmdEmulation() ?? null,
                left.pose,
                right.pose,
                left.index,
                right.index,
                left.rawPose,
                right.rawPose,
                left.controllerType,
                right.controllerType,
                state.nativeRaylibPacer?.getLastPredictedSecondsToPhotons() ?? 0,
              );
            };
          }
          state.displayOverlayHostActor = payload?.displayOverlayHostActor ?? null;
          notifyDisplayHostRenderOwner();
          if (payload?.displayOverlayHostActor) {
            // Capture loss and recovery reach the headset as toasts.
            PostMan.PostMessage({
              target: payload.displayOverlayHostActor,
              type: "SUBSCRIBESTATUS",
              payload: state.id,
            });
          }

          void refreshParticipantName(payload?.peersActor);
          await state.host!.start({
            width: payload?.width,
            height: payload?.height,
            title: payload?.title,
            debugWindow: payload?.debugWindow,
            vrSystemPointer: payload?.vrSystemPointer,
            vrCompositorPointer: payload?.vrCompositorPointer ?? null,
            vrInputPointer: payload?.vrInputPointer ?? null,
            vrChaperoneSetupPointer: payload?.vrChaperoneSetupPointer ?? null,
            wristMenuActor: payload?.wristMenuActor,
            displayOverlayHostActor: payload?.displayOverlayHostActor,
            desktopInputActor: payload?.desktopInputActor ?? null,
            peersActor: payload?.peersActor ?? null,
            sessionMode: payload?.sessionMode,
            alpha: payload?.alpha,
            skipWebGpuXrDraw: overlayMode === "raylib" && !payload?.debugWindow,
            nominalHmdDisplayHz: payload?.hmdDisplayFrequencyHz ?? null,
            externalFramePacing: state.decoupledRenderer ? false : undefined,
            useOpenVrOverlayFramePacing: includesRaylibOverlay(overlayMode) && !payload?.debugWindow
              ? false
              : undefined,
            disableOpenVrHmdPose: state.decoupledRenderer || state.raylibOpenVrPacedRaythree,
            onBeforeExternalControllerApply: onBeforeExternalControllerApply,
          });
        })().catch((error) => {
          log.error("startup failed: {error}", { error });
          state.startup = null;
          throw error;
        });
      }
    },
    /**
     * Where the shared world sits in the room, from a world origin source (the VRChat mod's
     * `worldOrigin.ts`), or null while it has none (an avatar without GPS): room space. The source
     * goes into the addressbook, so its leaving resets to room space too.
     */
    WORLDORIGIN: (
      payload: (OpenVR.HmdMatrix34 & { motion?: WorldOriginMotion | null; from?: string }) | null,
    ) => {
      if (!payload) {
        resetWorldOrigin();
        return;
      }
      if (payload.from && payload.from !== worldOriginActor) {
        worldOriginActor = payload.from;
        state.addressBook.add(payload.from as ActorId);
      }
      standingWorldOrigin = payload.m as Matrix34Tuple;
      worldOriginMotion = payload.motion ?? null;
      applyWorldOrigin();
      forwardWorldOriginToRenderOwner();
      notifyWorldOriginKnown();
    },
    /** A decoded depth block from the `vrchatDepth` actor (`markdown/vrchat-depth/README.md`). */
    VRCDEPTHFRAME: (payload: VrcDepthFramePayload) => {
      onVrcDepthFrame(payload);
    },
    VRCDEPTHSTOPPED: (_payload: null) => {
      lightVolumeCache.reset();
      vrcDepthHeadset.running = false;
      stopHeadsetDepth();
      stopVrcDepth();
    },
    /** The intake's id and whether depth is running: the headset source follows it. */
    VRCDEPTHINTAKE: (payload: { intake: string; running: boolean }) => {
      vrcDepthHeadset.intake = payload.intake;
      vrcDepthHeadset.running = payload.running;
    },
    /** VRChat's playspace scale, for frames the headset source decodes itself. */
    VRCDEPTHSCALE: (payload: { worldScale: number | null }) => {
      vrcDepthHeadset.reportedScale = payload.worldScale;
    },
    /** `latencyMs`: how long before arrival VRChat rendered a block (pairs it with the HMD). */
    SETVRCDEPTHOPTIONS: (
      payload: {
        latencyMs?: number;
        debugMesh?: boolean;
        scan?: "on" | "off" | "clear";
        voxelMeters?: number;
        /** Pin VRChat's Stream camera ahead of the headset (headCamera.ts). */
        headCamera?: boolean;
        /** VRChat's depth occludes PetPlay's objects in the headset (`VrcDepthOccluder`). */
        occlusion?: boolean;
        /** Decode depth on this render thread from VRChat's window (`headsetDepthSource.ts`). */
        headsetDecode?: boolean;
        headCameraOffset?: number;
      },
    ) => {
      if (typeof payload.occlusion === "boolean") {
        vrcDepthDebugStore.setOcclusion(payload.occlusion);
      }
      if (typeof payload.headsetDecode === "boolean") {
        vrcDepthHeadset.enabled = payload.headsetDecode;
        if (payload.headsetDecode) vrcDepthHeadset.lastError = null;
      }
      if (typeof payload.headCamera === "boolean" || typeof payload.headCameraOffset === "number") {
        setHeadCamera(payload.headCamera ?? vrcDepth.headCamera.enabled, payload.headCameraOffset);
      }
      if (typeof payload.latencyMs === "number") vrcDepth.latencyMs = payload.latencyMs;
      if (typeof payload.debugMesh === "boolean") vrcDepthDebugStore.setEnabled(payload.debugMesh);
      if (payload.scan === "on" || payload.scan === "off") {
        vrcDepth.scanEnabled = payload.scan === "on";
      }
      if (payload.scan === "clear") {
        vrcDepth.scan.clear();
        vrcDepthDebugStore.setScan(null);
      }
      if (typeof payload.voxelMeters === "number" && payload.voxelMeters > 0.005) {
        vrcDepth.scan.cellSize = payload.voxelMeters;
        vrcDepth.scan.clear();
        vrcDepthDebugStore.setScan(null);
      }
      return {
        latencyMs: vrcDepth.latencyMs,
        debugMesh: vrcDepthDebugStore.enabled(),
        scan: vrcDepth.scanEnabled,
        voxelMeters: vrcDepth.scan.cellSize,
        cells: vrcDepth.scan.cells.size,
        occlusion: vrcDepthDebugStore.occlusion(),
        headset: headsetDepthStatus(),
        headCamera: {
          enabled: vrcDepth.headCamera.enabled,
          offsetMeters: vrcDepth.headCamera.offsetMeters,
          sent: vrcDepth.headCamera.sent,
          modeSent: vrcDepth.headCamera.modeSent,
          depthCamera: vrcDepth.depthCamera,
          lastError: vrcDepth.headCamera.lastError,
        },
      };
    },
    GETVRCDEPTHSYNC: (_payload: void) => vrcDepthSyncStatus(),
    GETLIGHTVOLUMES: (_payload: void) => lightVolumeCache.status(),
    /** `lit`: a camera-attached crimson ball under VRChat's lighting instead of the fixed cube. */
    VRCDEPTHDEBUGCUBE: (
      payload: {
        enabled?: boolean;
        distance?: number;
        lit?: boolean;
        followCamera?: boolean;
        toggleFollow?: boolean;
      } | null,
    ) => {
      const scene = state.host?.getRaythreeSceneContext()?.scene as THREE.Scene | undefined;
      if (!scene) throw new Error("PetPlay scene is not running");
      const ball = scene.getObjectByName("vrc-depth-lit-sphere");
      if (payload?.toggleFollow && ball) {
        return {
          enabled: true,
          lit: true,
          followCamera: toggleDebugBallCameraFollow(ball),
          position: ball.position.toArray(),
        };
      }
      for (const name of ["vrc-depth-foreground-cube", "vrc-depth-lit-sphere"]) {
        const old = scene.getObjectByName(name) as THREE.Mesh | undefined;
        if (old) {
          old.removeFromParent();
          old.geometry.dispose();
          (old.material as THREE.Material).dispose();
        }
      }
      if (payload?.enabled === false) return { enabled: false };
      const alignment = vrcDepth.filter.get();
      const header = vrcDepth.debugFrame?.header;
      if (!alignment || !header) {
        throw new Error("Fresh depth alignment is required to place the cube");
      }
      const pose = applyWorldToTracking(alignment, cameraWorldPose(header));
      const distance = payload?.distance ?? 2;
      if (!Number.isFinite(distance) || distance < 0.3 || distance > 20) {
        throw new Error("Cube distance must be 0.3–20 metres");
      }
      if (payload?.lit) {
        const sphere = new THREE.Mesh(
          new THREE.SphereGeometry(0.3, 48, 32),
          new THREE.MeshStandardMaterial({ color: 0xdc143c, roughness: 0.6 }), // crimson
        );
        // Its own name: raythree's renderers cache geometry and material by object.
        sphere.name = "vrc-depth-lit-sphere";
        sphere.position.set(0, 0, -distance).applyQuaternion(
          new THREE.Quaternion(...pose.quaternion),
        )
          .add(new THREE.Vector3(...pose.position));
        scene.add(sphere);
        if (payload.followCamera !== false) attachDebugBallToCamera(sphere, distance);
        return {
          enabled: true,
          lit: true,
          followCamera: payload.followCamera !== false,
          distance,
          position: sphere.position.toArray(),
          radius: 0.3,
        };
      }
      const geometry = new THREE.BoxGeometry(0.5, 0.5, 0.5);
      const colors = new Float32Array(24 * 3);
      for (
        const [face, hex] of [0xff8800, 0xff5500, 0xffbb33, 0xa64d00, 0xff9933, 0xcc6600].entries()
      ) {
        const color = new THREE.Color(hex);
        for (let vertex = 0; vertex < 4; vertex++) color.toArray(colors, (face * 4 + vertex) * 3);
      }
      geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
      const cube = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ vertexColors: true }));
      cube.name = "vrc-depth-foreground-cube";
      cube.position.set(0, 0, -distance).applyQuaternion(new THREE.Quaternion(...pose.quaternion))
        .add(new THREE.Vector3(...pose.position));
      scene.add(cube);
      return { enabled: true, position: cube.position.toArray(), size: 0.5 };
    },
    OPENVRDISPLAYCHANGED: (
      payload: { reason?: string; rebuildOverlay?: boolean; refreshEyeGeometry?: boolean } | null,
    ) => {
      const reason = payload?.reason?.trim() || "OpenVR display event";
      return handleOpenVrDisplayChanged(reason, payload?.rebuildOverlay === true);
    },
    PEERSUPDATE: (
      payload: { peers?: PeerUpdateEntry[] } | null,
      message: import("../submodules/stageforge/mod.ts").Message,
    ) => {
      peerTrustPromptStore.setPeers(Array.isArray(payload?.peers) ? payload.peers : []);
      void refreshParticipantName(message.address.fm);
      return { prompts: peerTrustPromptStore.prompts().length };
    },
    PEERTRUSTTESTPROMPT: (
      payload: {
        clear?: boolean;
        displayName?: string;
        userId?: string;
        fingerprint?: string;
        mismatch?: boolean;
      } | null,
    ) => {
      if (payload?.clear) {
        peerTrustPromptStore.clear();
        return { prompts: peerTrustPromptStore.prompts() };
      }
      const item: PeerTrustPromptItem = {
        actorId: "peers@test",
        personId: payload?.userId ?? "usr_00000000-0000-0000-0000-000000000001",
        displayName: payload?.displayName ?? "TestFriend",
        fingerprint: payload?.fingerprint ?? "35c5-36c8-3ffc",
        trust: payload?.mismatch ? "key_mismatch" : "pending",
        pinnedFingerprint: payload?.mismatch ? "a1b2-c3d4-e5f6" : null,
      };
      peerTrustPromptStore.pushPrompt(item);
      return { prompts: peerTrustPromptStore.prompts() };
    },
    VRCCAMERADEBUGUPDATE: (
      payload: {
        cameraPose?: VrcCameraDebugPose | null;
        zoom?: number | null;
        originEstimate?: Vec3Tuple | null;
        lookAtTargetEstimate?: Vec3Tuple | null;
      },
    ) => {
      if (typeof payload.zoom === "number") {
        vrcCameraTracker.setFovYDeg(payload.zoom);
      }
      if (payload.cameraPose) {
        setVrcCameraDebugPose(payload.cameraPose);
        trackVrcCameraPose(payload.cameraPose);
      }
      if ("originEstimate" in payload) {
        setVrcCameraOriginEstimate(payload.originEstimate ?? null);
      }
      if ("lookAtTargetEstimate" in payload) {
        setVrcCameraLookAtTargetEstimate(payload.lookAtTargetEstimate ?? null);
      }
    },
    /**
     * Grab-to-calibrate for `camera: "vrc"` views: while this runs, hold the VRChat camera
     * and slowly turn it through several angles. Locomotion invalidates the result.
     */
    STARTVRCCAMERACALIBRATION: (payload: { durationMs?: number } | null) => {
      const durationMs = Math.max(2_000, payload?.durationMs ?? VRC_CAMERA_CALIBRATION_MS);
      vrcCameraTracker.startCalibration(durationMs);
      pushToast({
        title: "Calibrating VRChat camera",
        content: `Hold the camera and slowly turn it for ${Math.round(durationMs / 1000)} s`,
        timeoutMs: durationMs,
        hud: { id: CAMERA_NOTICE_ID, icon: "📷", seconds: durationMs / 1000 },
      });
      publishVrcCameraStatus();
      return vrcCameraTracker.status();
    },
    /** Ends a running capture now and solves with the samples so far. */
    STOPVRCCAMERACALIBRATION: (_payload: void) => {
      if (vrcCameraTracker.status().calibrating) {
        reportVrcCameraCalibration(vrcCameraTracker.finishCalibration());
      }
      publishVrcCameraStatus();
      return vrcCameraTracker.status();
    },
    CLEARVRCCAMERACALIBRATION: (_payload: void) => {
      vrcCameraTracker.clearCalibration();
      publishVrcCameraStatus();
      return vrcCameraTracker.status();
    },
    SETVRCCAMERALIVECALIBRATION: (payload: { enabled: boolean }) => {
      setVrcCameraLive(payload.enabled);
      return vrcCameraTracker.status();
    },
    VRCCAMERAVIEWSTATUS: (payload: VrcCameraLayerStatus) => {
      vrcCameraLayer = payload;
      publishVrcCameraStatus();
    },
    GETVRCCAMERACALIBRATION: (_payload: void) => vrcCameraTracker.status(),
    SETDESKTOPVIEWOFFSET: (
      payload: DesktopViewOffsetPayload | Vec3Tuple | null,
    ) => {
      if (!Array.isArray(payload) && typeof payload?.enabled === "boolean") {
        state.desktopViewControlEnabled = state.desktopViewControlAllowed &&
          payload.enabled;
        state.host?.setDesktopViewControlEnabled(
          state.desktopViewControlEnabled,
        );
        if (!state.desktopViewControlEnabled) {
          state.desktopViewOffset = [0, 0, 0];
          state.host?.setDesktopViewOffset(state.desktopViewOffset);
          return state.desktopViewOffset;
        }
      }
      if (!state.desktopViewControlEnabled) {
        state.desktopViewOffset = [0, 0, 0];
        state.host?.setDesktopViewOffset(state.desktopViewOffset);
        return state.desktopViewOffset;
      }
      const offset = Array.isArray(payload) ? payload : payload?.offset;
      if (
        !offset ||
        offset.length !== 3 ||
        !offset.every((value) => typeof value === "number" && Number.isFinite(value))
      ) {
        return state.desktopViewOffset;
      }
      const nextOffset: Vec3Tuple = [offset[0], offset[1], offset[2]];
      state.desktopViewOffset = nextOffset;
      state.host?.setDesktopViewOffset(nextOffset);
      return nextOffset;
    },
    /** Decoupled renderer only: reprojected per-eye overlays, or the head-locked panorama. */
    SETPRESENTMODE: async (mode: "projection" | "panorama") => {
      if (mode !== "projection" && mode !== "panorama") {
        throw new Error(`Unknown present mode ${mode}`);
      }
      state.raylibProjectionOverlayEnabled = mode === "projection";
      if (state.renderOwner) {
        await PostMan.PostMessage({
          target: state.renderOwner,
          type: "SETPRESENTMODE",
          payload: mode,
        }, true);
      }
      return mode;
    },
    SETOVERLAYPRESENTMODE: (mode: "panorama" | "projection") => {
      if (mode !== "panorama" && mode !== "projection") {
        throw new Error(`Unknown overlay present mode: ${mode}`);
      }
      state.raylibProjectionOverlayEnabled = mode === "projection";
      if (state.renderOwner) {
        PostMan.PostMessage({
          target: state.renderOwner,
          type: "SETPRESENTMODE",
          payload: mode,
        });
      }
      return { mode };
    },
    /** The head and controllers from `openXrRenderOwner`, every frame; null without tracking. */
    OPENXRINPUT: (input: OpenXrInput | null) => {
      state.host?.getDirectOpenVrInputSource().applyOpenXrInput(input);
      forwardGameInputBlock();
    },
    OPENXRBATTERIES: (readings: BatteryReadings) => publishBatteries(readings),
    /** An OpenXR session came up: size the eyes for its headset (answered with `SETEYESIZE`). */
    OPENXRVIEWS: (recommended: { width: number; height: number }) => {
      setHeadsetEyeSize(recommended.width, recommended.height);
      renderOwnerEyeSize = null;
      syncRenderOwnerEyeSize();
      gameInputBlockSent = { blocked: false, at: 0 };
    },
    OVERLAYRENDERSTATUS: (payload: { actorId: string; status: unknown }) => {
      if (payload.actorId === state.renderOwner) {
        state.renderOwnerStatus = payload.status;
        watchSceneFps();
        const nativeError = (payload.status as { nativeError?: string | null } | null)?.nativeError ??
          null;
        if (nativeError && nativeError !== state.lastNativeOverlayError) {
          pushToast({
            title: "Native overlays turned off",
            content: nativeError,
            source: "PetPlay",
            tone: "warning",
            hud: { seconds: 12 },
          });
        }
        state.lastNativeOverlayError = nativeError;
        const status = payload.status as { presentMode?: string; nativePanels?: boolean } | null;
        // Projection draws the desktops in-scene; native keeps them as their own quads.
        const shouldSuppress = status?.presentMode === "projection" && status.nativePanels !== true;
        if (state.displayOverlayHostActor && state.desktopSuppressedForProjection !== shouldSuppress) {
          state.desktopSuppressedForProjection = shouldSuppress;
          PostMan.PostMessage({
            target: state.displayOverlayHostActor,
            type: "SETSUPPRESSOVERLAYSFORPROJECTION",
            payload: shouldSuppress,
          });
        }
      }
    },
    STOPWEBXR: async (_payload: void) => {
      resetPlayspaceIfDirty();
      return await stopWebXR();
    },
    /**
     * Presentation repair without a process restart: re-show or rebuild the
     * overlay, or restart the whole rendering stack in this actor (`restart`).
     */
    REPAIRWEBXR: async (payload: { reason?: string; restart?: boolean } | null) => {
      const reason = payload?.reason ?? "operator request";
      if (state.decoupledRenderer) {
        await stopRenderOwner();
        await startRenderOwner();
        return { applied: "renderer-process-restart", ...getPresentationStatus() };
      }
      if (payload?.restart === true) {
        await restartRenderingStack(reason);
        return { applied: "restart", ...getPresentationStatus() };
      }
      return {
        applied: repairOverlayVisibility(reason),
        ...getPresentationStatus(),
      };
    },
    /** A renderer in another actor/process wants this scene's IR. */
    REGISTERWEBXRVIEW: (payload: RegisterWebXrViewPayload | null) => {
      const actorId = payload?.actorId;
      if (actorId == null || actorId.length === 0) {
        throw new Error("REGISTERWEBXRVIEW requires an actorId");
      }
      state.views.set(actorId, {
        label: payload?.label ?? "view",
        cameraControl: payload?.cameraControl === true,
        camera: payload?.camera === "vrc" ? "vrc" : "headset",
        primed: false,
        inFlight: false,
        sent: 0,
        acked: 0,
        dropped: 0,
        lastAckAt: 0,
        credit: new OverlaySceneCredit(payload?.wireFormat === OVERLAY_SCENE_WIRE_FORMAT ? 2 : 1),
        compactWire: payload?.wireFormat === OVERLAY_SCENE_WIRE_FORMAT,
        wireEncoder: new OverlaySceneWireEncoder(),
        lastWireBytes: 0,
        lastEncodeMs: 0,
        lastSentSceneFrame: -1,
        ownsTracking: payload?.ownsTracking === true,
        lastFingerprint: null,
        lastSentAt: 0,
        unchangedSkipped: 0,
      });
      // The view asked for camera control, so grant what STARTWEBXR gatekeeps for
      // the legacy desktop surface: an observer that may nudge the shared view.
      if (payload?.cameraControl === true) {
        state.desktopViewControlAllowed = true;
        state.desktopViewControlEnabled = true;
        state.host?.setDesktopViewControlEnabled(true);
      }
      log.info("view registered: {actorId} ({label}, cameraControl={cameraControl})", {
        actorId,
        label: payload?.label ?? "view",
        cameraControl: payload?.cameraControl === true,
      });
      return getWebXrViewsStatus();
    },
    UNREGISTERWEBXRVIEW: (payload: { actorId?: string } | null) => {
      const actorId = payload?.actorId;
      if (actorId != null) {
        state.views.delete(actorId);
      }
      if (state.views.size === 0) {
        // Nothing is observing any more; fall back to the STARTWEBXR policy.
        state.desktopViewControlAllowed = state.lastStartPayload?.desktopViewControlEnabled ??
          false;
        state.desktopViewControlEnabled = state.desktopViewControlAllowed;
        state.desktopViewOffset = [0, 0, 0];
        state.host?.setDesktopViewControlEnabled(state.desktopViewControlEnabled);
        state.host?.setDesktopViewOffset(state.desktopViewOffset);
      }
      return getWebXrViewsStatus();
    },
    /** Consumer owns this delivery's dependencies; return bounded transport credit. */
    FOLLOWRELEASED: (payload: { seq: number; pose: number[] | null }) => {
      const settled = settleFollowRelease(payload.seq, payload.pose);
      // Keep overlay_renderer's release freeze aligned with the winning landing pose (e.g. from
      // displayOverlayHost) so attached UI toolbars don't hold 1 frame behind and then snap.
      if (settled && payload.pose && state.decoupledRenderer && state.renderOwner) {
        PostMan.PostMessage({
          target: state.renderOwner,
          type: "FOLLOWFREEZEUPDATE",
          payload: { space: settled.space, pair: settled.pair, pose: payload.pose },
        });
      }
    },
    WEBXRVIEWFRAMEACK: (
      payload: {
        actorId?: string;
        delivery?: SceneDelivery;
      } | null,
    ) => {
      const view = payload?.actorId == null ? null : state.views.get(payload.actorId);
      if (view == null) {
        return getWebXrViewsStatus();
      }
      if (!view.credit.acknowledge(payload?.delivery)) return getWebXrViewsStatus();
      if (view.compactWire && payload?.delivery) view.wireEncoder.acknowledge(payload.delivery);
      view.inFlight = view.credit.busy;
      view.acked += 1;
      view.lastAckAt = Date.now();
      // A scene may have been extracted and skipped while this delivery held credit.
      // Publish its current state now, rather than wait for a further simulation tick.
      if (
        state.decoupledRenderer &&
        (state.host?.getFrameCount() ?? -1) > view.lastSentSceneFrame
      ) {
        publishViewOnlyFrame(true);
      }
      return getWebXrViewsStatus();
    },
    SETTINGUPDATE: (payload: { key?: string; value?: unknown } | null) => {
      if (!payload?.key || !isSettingKey(payload.key)) return { ok: false };
      applyingRemoteSetting = true;
      try {
        setSetting(payload.key as SettingKey, payload.value as Settings[SettingKey]);
      } finally {
        applyingRemoteSetting = false;
      }
      return { ok: true };
    },
    /** An actor that draws its own part of the scene (`classes/sceneActors/sceneSource.tsx`). */
    ADDSCENESOURCE: (payload: SceneSourceRequest) => sceneSources.add(payload),
    REMOVESCENESOURCE: (payload: { sourceId: string }) => sceneSources.remove(payload.sourceId),
    HAPTIC_PULSE: (payload: { hand: HapticHand; pulse: HapticPulse } | null) => {
      if (!payload) return { ok: false };
      state.host?.getDirectOpenVrInputSource().vibrate(payload.hand, payload.pulse);
      return { ok: true };
    },
    /** The settings UI's search takes the VR keyboard, or gives it back. */
    SETTINGSTEXTINPUT: (payload: { active?: boolean } | null) => {
      releaseSettingsKeyboard?.();
      releaseSettingsKeyboard = null;
      const target = state.settingsUiActor;
      if (payload?.active && target) {
        releaseSettingsKeyboard = captureKeyboard(
          (event) => PostMan.PostMessage({ target, type: "TEXTKEY", payload: event }),
          () => PostMan.PostMessage({ target, type: "TEXTLOST", payload: null }),
        );
      }
      return { ok: true };
    },
    SETTINGSCLOSED: () => {
      applyExternalSettingsOpen(false);
      if (state.chromeUiActor) {
        PostMan.PostMessage({
          target: state.chromeUiActor,
          type: "SYNCWORKSPACESTATE",
          payload: { settingsOpen: false },
        });
      }
      return { ok: true };
    },
    RESTARTSETTINGSUI: async () => {
      await stopSettingsUi();
      await startSettingsUi();
      return { ok: true, settingsUiActor: state.settingsUiActor };
    },
    RESTARTCHROMEUI: async () => {
      await stopChromeUi();
      await startChromeUi();
      return { ok: true, chromeUiActor: state.chromeUiActor };
    },
    CHROMEACTION: (
      payload:
        | { kind: "windowLayerVisible"; visible: boolean }
        | { kind: "toolEditMode"; active: boolean }
        | { kind: "recenter" }
        | { kind: "settingsOpen"; open: boolean }
        | null,
    ) => {
      if (!payload) return { ok: false };
      if (payload.kind === "windowLayerVisible") setWindowLayerVisible(payload.visible);
      else if (payload.kind === "toolEditMode") setToolEditMode(payload.active);
      else if (payload.kind === "recenter") requestLayoutRecenter();
      else if (payload.kind === "settingsOpen") setSettingsWindowOpen(payload.open);
      return { ok: true };
    },
    WORKSPACELAYOUTACTION: (
      payload:
        | { kind: "assign"; displayId: string; outputId: string }
        | { kind: "add"; outputId: string }
        | { kind: "save"; slot: number }
        | { kind: "load"; slot: number }
        | null,
    ) => {
      if (!payload) return { ok: false };
      if (payload.kind === "assign") assignWorkspaceLayoutOutput(payload.displayId, payload.outputId);
      else if (payload.kind === "add") addWorkspaceLayoutOutput(payload.outputId);
      else if (payload.kind === "save") saveLayoutSlot(payload.slot);
      else if (payload.kind === "load") loadLayoutSlot(payload.slot);
      return { ok: true };
    },
    PUSHTOAST: (toast: ToastInput | null) => {
      if (!toast) return { ok: false };
      pushToast(toast);
      return { ok: true };
    },
    RAYFOCUS: (msg: RayFocusMessage | null) => {
      if (!msg) return { ok: false };
      if (msg.sourceId === "webxr") {
        setOtherActorBehind(msg.hand, msg.focused ? msg.otherActorBehind ?? null : null);
      }
      if (msg.focused && msg.sourceId !== "webxr") {
        focusedSecondaryByHand[msg.hand] = msg.sourceId;
        setExternalRayFocus(msg.hand, {
          sourceId: msg.sourceId,
          distance: msg.distance,
          cursorPlane: msg.cursorPlane,
        });
      } else if (!msg.focused && focusedSecondaryByHand[msg.hand] === msg.sourceId) {
        focusedSecondaryByHand[msg.hand] = null;
        setExternalRayFocus(msg.hand, null);
      }
      return { ok: true };
    },
  } as const,
);

/** Consecutive rebuild attempts, reset by the first frame that submits cleanly. */
let raylibOverlayRecoveryAttempts = 0;
const MAX_RAYLIB_OVERLAY_RECOVERY_ATTEMPTS = 10;

/**
 * Presentation watch — the XR image can stop being drawn without any error
 * surfacing: the pump keeps uploading into a texture SteamVR no longer imports,
 * or the compositor stops drawing an overlay we still call `present()` on. Both
 * are repaired here, in place, because the alternative is a process restart.
 */
const presentationWatch = {
  running: false,
  loop: null as Promise<void> | null,
  lastUploadedFrames: 0,
  lastAdvanceAt: 0,
  invisibleSince: 0,
  repairs: 0,
  reShows: 0,
  overlayRebuilds: 0,
  restarts: 0,
  lastRepairReason: null as string | null,
  lastRepairAt: 0,
};

const PRESENTATION_WATCH_INTERVAL_MS = 1_000;
/** No presented frame for this long means the pump or the compositor died. */
const PRESENTATION_STALL_MS = 2_500;
/** Overlay reported invisible for this long means we re-show, then rebuild. */
const OVERLAY_INVISIBLE_GRACE_MS = 2_000;
/** A restart is a last resort; keep it bounded so a doomed stack cannot spin. */
const MAX_PRESENTATION_RESTARTS = 5;
/** Pause after a failed overlay frame before rebuilding and retrying. */
const OVERLAY_FRAME_FAILURE_BACKOFF_MS = 250;
/** Cap for the doubling backoff; the watchdog restarts the stack before this runs away. */
const MAX_OVERLAY_FRAME_FAILURE_BACKOFF_MS = 4_000;

function getPresentationStatus() {
  const overlay = state.raylibOverlay;
  return {
    watching: presentationWatch.running,
    overlayVisible: overlay?.isVisible() ?? null,
    uploadedFrames: state.uploadedFrames,
    stalledMs: presentationWatch.lastAdvanceAt === 0
      ? 0
      : Math.max(0, Date.now() - presentationWatch.lastAdvanceAt),
    repairs: presentationWatch.repairs,
    reShows: presentationWatch.reShows,
    overlayRebuilds: presentationWatch.overlayRebuilds,
    restarts: presentationWatch.restarts,
    lastRepairReason: presentationWatch.lastRepairReason,
    lastRepairAt: presentationWatch.lastRepairAt,
  };
}

/** Drop the overlay handle: the next presented frame creates and imports a new one. */
function dropRaylibOverlayForRecreate(reason: string): void {
  const overlay = state.raylibOverlay;
  if (overlay == null) {
    return;
  }
  overlayLog.info("dropping OpenVR overlay handle ({reason})", { reason });
  try {
    overlay.cleanup();
  } catch (error) {
    overlayLog.error("overlay cleanup failed: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  state.raylibOverlay = null;
}

let lastWatchedHmdConnected: boolean | null = null;
let lastDisplayRebuildAt = 0;
const DISPLAY_REBUILD_COOLDOWN_MS = 1000;

function handleOpenVrDisplayChanged(reason: string, rebuildOverlay: boolean): {
  reason: string;
  eyeGeometryApplied: boolean;
  reanchoredPlayspace: boolean;
  rebuiltOverlay: boolean;
} {
  const playspaceEvent = isPlayspaceEventReason(reason);
  // Our own Space Move, echoed back by SteamVR: the headset and the picture are fine.
  if (playspaceEvent && playspaceMovedRecently()) {
    return { reason, eyeGeometryApplied: false, reanchoredPlayspace: false, rebuiltOverlay: false };
  }
  const eyeGeometryApplied = applyOpenVrEyeGeometry();
  if (state.nativeRaylibVrSystem) {
    applyHeadsetEyeSize(state.nativeRaylibVrSystem);
  }
  const reanchoredPlayspace = rebuildOverlay ? reanchorPlayspaceFrame() : false;
  let rebuiltOverlay = false;
  const now = Date.now();
  if (rebuildOverlay && state.overlayRunning && now - lastDisplayRebuildAt >= DISPLAY_REBUILD_COOLDOWN_MS) {
    lastDisplayRebuildAt = now;
    presentationWatch.repairs += 1;
    presentationWatch.overlayRebuilds += 1;
    presentationWatch.lastRepairReason = `display-changed: ${reason}`;
    presentationWatch.lastRepairAt = now;
    // Reset cached controller indices so SteamLink reconnect re-binds the active hands.
    state.nativeRaylibLeftControllerIndex = -1;
    state.nativeRaylibRightControllerIndex = -1;
    dropRaylibOverlayForRecreate(reason);
    state.raylibOverlayRaylib?.invalidateRenderTargets();
    rebuiltOverlay = true;
    overlayLog.info(
      "auto-repaired overlay + eye geometry + playspace (reanchored={reanchoredPlayspace}) after {reason}",
      { reanchoredPlayspace, reason },
    );
    // Putting the headset back on and a moved playspace are everyday things, not news.
    if (!playspaceEvent && reason !== "VREvent_LeaveStandbyMode") {
      logNotice(["webxr", "overlay"], "Headset reconnected", {}, {
        id: "display-rebuilt",
        icon: "🥽",
      });
    }
  }
  return { reason, eyeGeometryApplied, reanchoredPlayspace, rebuiltOverlay };
}

/**
 * Bounded, in-actor repair of the presentation path: re-show the overlay when the
 * compositor stopped drawing it, rebuild its handle when showing does not stick.
 */
function repairOverlayVisibility(reason: string): string {
  presentationWatch.repairs += 1;
  presentationWatch.lastRepairReason = reason;
  presentationWatch.lastRepairAt = Date.now();
  const overlay = state.raylibOverlay;
  if (overlay == null) {
    return "no overlay to repair";
  }
  if (overlay.show()) {
    presentationWatch.reShows += 1;
    overlayLog.info("presentation repair: re-showed overlay ({reason})", { reason });
    return "re-showed overlay";
  }
  presentationWatch.overlayRebuilds += 1;
  dropRaylibOverlayForRecreate(`unrepairable visibility: ${reason}`);
  return "rebuilt overlay handle";
}

/**
 * The in-actor equivalent of a restart: stop the rendering stack and re-post the
 * last `STARTWEBXR` payload into this same actor. No process restart, no user
 * action, and `__RESTORE__` uses exactly the same path.
 */
async function restartRenderingStack(reason: string): Promise<void> {
  const payload = state.lastStartPayload;
  presentationWatch.restarts += 1;
  presentationWatch.lastRepairReason = `restart: ${reason}`;
  presentationWatch.lastRepairAt = Date.now();
  overlayLog.error(
    "presentation watchdog restarting the rendering stack (attempt {attempt}): {reason}",
    { attempt: presentationWatch.restarts, reason },
  );
  stopPresentationWatch();
  await stopWebXR();
  if (payload == null) {
    overlayLog.error("no start payload to restart with");
    return;
  }
  setTimeout(() => {
    PostMan.PostMessage({ target: state.id, type: "STARTWEBXR", payload });
  }, 0);
}

function stopPresentationWatch(): void {
  presentationWatch.running = false;
  lastWatchedHmdConnected = null;
}

/** True once an overlay is configured, i.e. once frames are expected to appear. */
function expectsPresentation(): boolean {
  return state.raylibOverlayConfig != null || state.webGpuOverlayConfig != null;
}

/**
 * A failed overlay frame is a *rendering* failure, not a session failure: drop
 * the overlay handle so the next frame rebuilds it, keep the XR tick alive (in
 * raylib mode the external pacer is driven from this loop, so stopping here
 * would freeze the whole scene), and back off — retrying at frame rate recreates
 * the overlay dozens of times a second, which corrupts native state (observed:
 * `double free or corruption`). Render targets are *not* invalidated here; the
 * invalid-texture recovery path owns that, and the watchdog escalates to a stack
 * restart when the overlay cannot be re-established.
 */
async function handleOverlayFrameFailure(error: unknown, label: string): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  presentationWatch.repairs += 1;
  presentationWatch.lastRepairReason = `${label}: ${message}`;
  presentationWatch.lastRepairAt = Date.now();
  overlayFrameFailureBackoffMs = Math.min(
    overlayFrameFailureBackoffMs * 2,
    MAX_OVERLAY_FRAME_FAILURE_BACKOFF_MS,
  );
  overlayLog.error("{label} failed: {message} (retrying in {backoffMs} ms)", {
    label,
    message,
    backoffMs: overlayFrameFailureBackoffMs,
  });
  dropRaylibOverlayForRecreate("frame failure");
  state.host?.stepExternalFrame();
  await wait(overlayFrameFailureBackoffMs);
}

let overlayFrameFailureBackoffMs = OVERLAY_FRAME_FAILURE_BACKOFF_MS;

/**
 * Watches what SteamVR actually draws, not what we asked it to draw: a stall in
 * presented frames restarts the rendering stack, and an overlay the compositor
 * stopped drawing is re-shown, then rebuilt.
 */
function startPresentationWatch(): void {
  if (state.decoupledRenderer) return;
  if (presentationWatch.running) {
    return;
  }
  presentationWatch.running = true;
  presentationWatch.lastUploadedFrames = state.uploadedFrames;
  presentationWatch.lastAdvanceAt = Date.now();
  presentationWatch.invisibleSince = 0;
  presentationWatch.loop = (async () => {
    try {
      while (presentationWatch.running) {
        await wait(PRESENTATION_WATCH_INTERVAL_MS);
        if (!presentationWatch.running) break;
        const now = Date.now();
        // A stopped pump with a live stack means the presentation path died.
        if (!state.overlayRunning) {
          if (state.startup == null) break;
          if (presentationWatch.restarts < MAX_PRESENTATION_RESTARTS) {
            await restartRenderingStack("overlay pump stopped");
          } else {
            presentationWatch.lastRepairReason = "overlay pump stopped; restart budget exhausted";
            presentationWatch.lastRepairAt = now;
          }
          continue;
        }
        // Before a runtime is attached nothing is expected to be presented yet.
        if (!expectsPresentation()) {
          presentationWatch.lastAdvanceAt = now;
          presentationWatch.invisibleSince = 0;
          continue;
        }
        // Advancing uploads only move the stall baseline: an overlay can keep
        // accepting textures while the compositor no longer draws it, which is
        // the case this watch exists for, so visibility is checked every tick.
        if (state.uploadedFrames !== presentationWatch.lastUploadedFrames) {
          presentationWatch.lastUploadedFrames = state.uploadedFrames;
          presentationWatch.lastAdvanceAt = now;
        }
        if (now - presentationWatch.lastAdvanceAt > PRESENTATION_STALL_MS) {
          presentationWatch.invisibleSince = 0;
          if (presentationWatch.restarts < MAX_PRESENTATION_RESTARTS) {
            await restartRenderingStack(
              `no presented frames for ${now - presentationWatch.lastAdvanceAt} ms`,
            );
          } else {
            presentationWatch.lastRepairReason = "presentation stalled; restart budget exhausted";
            presentationWatch.lastRepairAt = now;
          }
          continue;
        }
        // Belt-and-suspenders reconnect check: even if an OpenVR event was missed, a
        // `false -> true` transition on HMD connection or a changed eye-to-head IPD repairs
        // the panorama overlay and eye geometry automatically.
        const vrSys = state.nativeRaylibVrSystem;
        if (vrSys != null) {
          try {
            const connected = vrSys.IsTrackedDeviceConnected(OpenVR.k_unTrackedDeviceIndex_Hmd);
            if (lastWatchedHmdConnected === false && connected) {
              handleOpenVrDisplayChanged("HMD connection restored", true);
            }
            lastWatchedHmdConnected = connected;
            const leftEye = vrSys.GetEyeToHeadTransform(OpenVR.Eye.Eye_Left);
            const rightEye = vrSys.GetEyeToHeadTransform(OpenVR.Eye.Eye_Right);
            const liveIpd = Math.abs((rightEye?.m?.[0]?.[3] ?? 0) - (leftEye?.m?.[0]?.[3] ?? 0));
            const hostIpd = state.host?.getEffectiveIpdMeters?.(0) ?? 0;
            if (liveIpd > 0.03 && liveIpd < 0.12 && Math.abs(liveIpd - hostIpd) > 0.0002) {
              handleOpenVrDisplayChanged(
                `IPD changed (${(hostIpd * 1000).toFixed(1)}mm -> ${(liveIpd * 1000).toFixed(1)}mm)`,
                false,
              );
            }
          } catch {
            // Transient OpenVR error during reconnect; next tick will retry.
          }
        }
        const visible = state.raylibOverlay?.isVisible() ?? null;
        if (visible !== false) {
          presentationWatch.invisibleSince = 0;
          continue;
        }
        presentationWatch.invisibleSince ||= now;
        if (now - presentationWatch.invisibleSince >= OVERLAY_INVISIBLE_GRACE_MS) {
          presentationWatch.invisibleSince = 0;
          repairOverlayVisibility("overlay invisible to the compositor");
        }
      }
    } finally {
      presentationWatch.running = false;
      presentationWatch.loop = null;
    }
  })();
}

/**
 * Rebuild the raylib render targets after a rejected submission.
 *
 * Returns false to skip this frame. Only after repeated failures does the
 * overlay stop for good, so a one-off invalidation no longer leaves the session
 * showing nothing but the WebXR shell until restart.
 */
function recoverRaylibOverlayTargets(reason: string): boolean {
  state.raylibPendingProjectionFrame = null;
  state.raylibShownProjectionTexture = -1;
  raylibOverlayRecoveryAttempts++;
  if (raylibOverlayRecoveryAttempts > MAX_RAYLIB_OVERLAY_RECOVERY_ATTEMPTS) {
    state.overlayRunning = false;
    overlayLog.error("{reason}; giving up after {maxAttempts} rebuild attempts", {
      reason,
      maxAttempts: MAX_RAYLIB_OVERLAY_RECOVERY_ATTEMPTS,
    });
    return false;
  }
  overlayLog.warning("{reason}; rebuilding raylib render targets (attempt {attempt})", {
    reason,
    attempt: raylibOverlayRecoveryAttempts,
  });
  try {
    state.raylibOverlayRaylib?.invalidateRenderTargets();
  } catch (error) {
    overlayLog.error("raylib render target rebuild failed: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // The output texture handle changes with the rebuild; keep presenting the old
  // one and SteamVR can keep drawing a texture that no longer exists. Dropping
  // the overlay makes the next frame create a fresh handle and import.
  dropRaylibOverlayForRecreate("render target rebuild");
  return false;
}

/**
 * Feed the headset's real eye transforms to the WebXR host.
 *
 * Without this the emulated device's nominal IPD is used, so the rendered
 * stereo disparity does not match the eyes actually viewing it and WebXR
 * content sits at a different depth than the OpenVR overlays beside it.
 * Safe to call repeatedly; it no-ops until both the system and host exist.
 */
/** Scale the eye targets were last sized for; a different one from Settings rebuilds them. */
let appliedRenderScale = getRenderScale();
let renderScaleDirty = false;
/** Eye size the decoupled renderer was last given; it follows {@link getRaylibNativeEyeSize}. */
let renderOwnerEyeSize: number | null = null;

/**
 * Keeps the decoupled renderer at the eye size PetPlay would render at. It starts before the
 * headset is known (so at the default), and SteamVR's recommended size or the saved scale can
 * change later; without this it kept rendering 3560 for a 2936 headset.
 */
function syncRenderOwnerEyeSize(): void {
  if (!state.renderOwner) return;
  const eyeSize = getRaylibNativeEyeSize();
  if (eyeSize === renderOwnerEyeSize) return;
  renderOwnerEyeSize = eyeSize;
  overlayLog.info("render resolution {scalePct}%: eye {eyeSize}", {
    scalePct: Math.round(getRenderScale() * 100),
    eyeSize,
  });
  PostMan.PostMessage({
    target: state.renderOwner,
    type: "SETEYESIZE",
    payload: eyeSize,
  });
}

subscribeRenderResolution(() => {
  if (state.renderOwner) {
    appliedRenderScale = getRenderScale();
    renderScaleDirty = false;
    syncRenderOwnerEyeSize();
    return;
  }
  if (getRenderScale() !== appliedRenderScale) renderScaleDirty = true;
});

/**
 * Rebuilds the eye targets at the new render resolution, between frames. The same steps as
 * {@link recoverRaylibOverlayTargets}: nothing pending is presented from the old targets, and the
 * overlay handle is dropped so the next frame imports the new texture. Skips this frame.
 */
function applyRenderScaleChange(): boolean {
  renderScaleDirty = false;
  appliedRenderScale = getRenderScale();
  state.raylibPendingProjectionFrame = null;
  state.raylibShownProjectionTexture = -1;
  dropRaylibOverlayForRecreate("render resolution change");
  state.raylibOverlayRaylib?.followHeadsetEyeSize();
  state.raylibOverlayRaylib?.invalidateRenderTargets();
  overlayLog.info("render resolution {scalePct}%: eye {eyeSize}", {
    scalePct: Math.round(appliedRenderScale * 100),
    eyeSize: getRaylibNativeEyeSize(),
  });
  return false;
}

let lastLoggedHeadsetEyeKey: string | null = null;
let lastLoggedIpdMm: number | null = null;
const lastLoggedControllerIndex: Record<"left" | "right", number | null> = {
  left: null,
  right: null,
};

function applyHeadsetEyeSize(sys: OpenVR.IVRSystem): void {
  const size = new Uint32Array(2);
  sys.GetRecommendedRenderTargetSize(
    Deno.UnsafePointer.of(size.subarray(0, 1)),
    Deno.UnsafePointer.of(size.subarray(1)),
  );
  const eye = setHeadsetEyeSize(size[0]!, size[1]!);
  // The targets are about to follow this size and its saved scale: nothing left to rebuild.
  appliedRenderScale = getRenderScale();
  renderScaleDirty = false;
  const eyeSize = getRaylibNativeEyeSize();
  const eyeKey = `${size[0]}x${size[1]}:${eyeSize}`;
  if (eyeKey !== lastLoggedHeadsetEyeKey) {
    lastLoggedHeadsetEyeKey = eyeKey;
    overlayLog.info("headset recommends {recW}x{recH} per eye; rendering {eyeSize}", {
      recW: size[0],
      recH: size[1],
      eyeSize,
    });
  } else {
    overlayLog.debug("headset recommends {recW}x{recH} per eye; rendering {eyeSize}", {
      recW: size[0],
      recH: size[1],
      eyeSize,
    });
  }
  if (eye != null) state.raylibOverlayRaylib?.followHeadsetEyeSize();
  syncRenderOwnerEyeSize();
}

function applyOpenVrEyeGeometry(): boolean {
  const sys = state.nativeRaylibVrSystem;
  const host = state.host;
  if (!sys || !host?.setOpenVrEyeToHeadTransforms) return false;
  try {
    const left = sys.GetEyeToHeadTransform(OpenVR.Eye.Eye_Left);
    const right = sys.GetEyeToHeadTransform(OpenVR.Eye.Eye_Right);
    const applied = host.setOpenVrEyeToHeadTransforms(left, right);
    if (applied) {
      const ipd = host.getEffectiveIpdMeters(0);
      const ipdMm = Number((ipd * 1000).toFixed(1));
      if (ipdMm !== lastLoggedIpdMm) {
        lastLoggedIpdMm = ipdMm;
        log.info("using headset eye transforms (ipd={ipdMm}mm)", { ipdMm });
      } else {
        log.debug("using headset eye transforms (ipd={ipdMm}mm)", { ipdMm });
      }
    } else {
      log.warning("headset eye transforms unusable; keeping emulated IPD");
    }
    return applied;
  } catch (error) {
    log.error("could not read eye transforms: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>;

async function evaluateWebXrJs(code: string) {
  const names = ["state", "host", "THREE", "PostMan", "globalThis", "moduleUrl"];
  const values = [state, state.host, THREE, PostMan, globalThis, import.meta.url];
  // A throwing expression must come back as data. This runs inside the actor's
  // worker, so an escaping rejection is an unhandled error that kills PetPlay.
  try {
    let evaluator: (...values: unknown[]) => Promise<unknown>;
    try {
      // Prefer expression form so `state.foo` returns a value without `return`.
      evaluator = new AsyncFunction(...names, `"use strict"; return (${code}\n);`);
    } catch {
      // A statement body can still be a syntax error; that must be reported too.
      evaluator = new AsyncFunction(...names, `"use strict"; ${code}`);
    }
    const result = await evaluator(...values);
    return {
      ok: true,
      type: result === null ? "null" : typeof result,
      inspected: Deno.inspect(result, {
        depth: 8,
        iterableLimit: 200,
        strAbbreviateSize: 20_000,
        getters: false,
        colors: false,
      }),
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    };
  }
}

globalThis.addEventListener("unload", () => {
  state.overlayRunning = false;
  state.webGpuOverlay?.cleanup();
  state.webGpuOverlayGl?.cleanup();
  state.raylibOverlay?.cleanup();
  state.raylibProjectionOverlays?.cleanup();
  state.raylibOverlayRaylib?.cleanup();
  configureInputFocusOverlays(null);
  closeRaylibAudio();
  state.webGpuOverlay = null;
  state.raylibProjectionOverlays = null;
  state.webGpuOverlayGl = null;
  state.raylibOverlay = null;
  state.raylibOverlayRaylib = null;
  state.webGpuOverlayConfig = null;
  state.raylibOverlayConfig = null;
  void state.host?.stop();
});

/** Extra renderer of this scene: its own process, its own rate, no local scene. */
type WebXrViewChannel = {
  compactWire: boolean;
  wireEncoder: OverlaySceneWireEncoder;
  lastWireBytes: number;
  lastEncodeMs: number;
  lastSentSceneFrame: number;
  label: string;
  credit: OverlaySceneCredit;
  /** The view drives `SETDESKTOPVIEWOFFSET` for the shared viewpoint. */
  cameraControl: boolean;
  /** `vrc`: frames carry the calibrated VRChat camera pose and a transparent background. */
  camera: "headset" | "vrc";
  /** False until the first dependency-complete asset delivery has been shipped. */
  primed: boolean;
  /** All transport credits occupied; further frames are skipped, not queued. */
  inFlight: boolean;
  sent: number;
  acked: number;
  dropped: number;
  lastAckAt: number;
  /** Samples its own head/hand tracking, so scenes differing only in that state are skipped. */
  ownsTracking: boolean;
  lastFingerprint: number | null;
  lastSentAt: number;
  unchangedSkipped: number;
};

type RegisterWebXrViewPayload = {
  wireFormat?: string;
  actorId?: string;
  label?: string;
  cameraControl?: boolean;
  ownsTracking?: boolean;
  camera?: "headset" | "vrc";
};

/** A tracking-owning view still gets an unchanged scene this often: liveness and loss recovery. */
const UNCHANGED_SCENE_KEEPALIVE_MS = 1000;

/** True when any registered view drives the shared viewpoint. */
function hasViewCameraControl(): boolean {
  for (const view of state.views.values()) {
    if (view.cameraControl) return true;
  }
  return false;
}

/** Default grab-to-calibrate capture length. */
const VRC_CAMERA_CALIBRATION_MS = 10_000;
/** A fit worse than this probably paired the camera with the wrong motion. */
const VRC_CAMERA_CALIBRATION_WARN_RMS_METERS = 0.03;

const vrcCameraSolver = createVrcCameraWorkerSolver();
const vrcCameraTracker = new VrcCameraTracker(vrcCameraSolver, () => publishVrcCameraStatus());
let vrcCameraLayer: VrcCameraLayerStatus = { running: false, width: null, height: null };
let vrcCameraPublishedAt = 0;
function publishVrcCameraStatus(): void {
  vrcCameraPublishedAt = Date.now();
  vrcCameraStore.publish({ tracker: vrcCameraTracker.status(), layer: vrcCameraLayer });
}
function setVrcCameraLive(on: boolean): void {
  if (on) vrcCameraTracker.beginLiveCalibration();
  else vrcCameraTracker.endLiveCalibration();
  syncVrcControllerRecorder();
  publishVrcCameraStatus();
}
/**
 * While live calibration runs, record the controllers about every frame so each OSC camera pose
 * can be paired with them at the moment it arrived (`ControllerPoseHistory`).
 */
let vrcControllerRecorder: ReturnType<typeof setInterval> | null = null;
function recordVrcControllers(): void {
  const inputs = state.host?.getDirectOpenVrInputs();
  vrcCameraTracker.recordControllers({
    left: trackedPose(inputs?.controllers.left ?? null),
    right: trackedPose(inputs?.controllers.right ?? null),
  });
}
function syncVrcControllerRecorder(): void {
  const live = vrcCameraTracker.status().live;
  if (live && vrcControllerRecorder == null) {
    vrcControllerRecorder = setInterval(() => {
      if (!vrcCameraTracker.status().live) syncVrcControllerRecorder();
      else recordVrcControllers();
    }, 8);
  } else if (!live && vrcControllerRecorder != null) {
    clearInterval(vrcControllerRecorder);
    vrcControllerRecorder = null;
  }
}
vrcCameraStore.setControls({
  setLive: setVrcCameraLive,
  clear() {
    vrcCameraTracker.clearCalibration();
    publishVrcCameraStatus();
  },
  async refreshLayer() {
    if (!state.mainActor) throw new Error("Camera layer host unavailable");
    await PostMan.PostMessage({
      target: state.mainActor,
      type: "VRCCAMERAVIEWSTATUS",
      payload: null,
    }, true);
  },
  async setLayer(running) {
    if (!state.mainActor) throw new Error("Camera layer host unavailable");
    await PostMan.PostMessage({
      target: state.mainActor,
      type: running ? "STARTVRCCAMERAVIEW" : "STOPVRCCAMERAVIEW",
      payload: null,
    }, true);
  },
});
vrcCameraStore.setPredictor(() =>
  vrcCameraTracker.status().live || vrcCameraLayer.running
    ? vrcCameraTracker.currentViewPose()
    : null
);
publishVrcCameraStatus();

function trackVrcCameraPose(pose: VrcCameraDebugPose): void {
  const inputs = state.host?.getDirectOpenVrInputs();
  const controllers = {
    left: trackedPose(inputs?.controllers.left ?? null),
    right: trackedPose(inputs?.controllers.right ?? null),
  };
  // Extends the history to now, so it covers the moment the pose arrived.
  vrcCameraTracker.recordControllers(controllers);
  const result = vrcCameraTracker.onWorldPose(pose, controllers, Date.now(), pose.receivedAt);
  if (result) reportVrcCameraCalibration(result.calibration);
  if (result || Date.now() - vrcCameraPublishedAt >= 250) publishVrcCameraStatus();
}

/**
 * VRChat depth sync: each decoded block gives VRChat's camera and the wearer's viewpoint in
 * VRChat's world. The viewpoint against the headset's tracking pose at render time gives world →
 * tracking, which places the camera for the VRC camera layer and the depth for the debug mesh.
 */
const vrcDepth = {
  history: new PoseHistory(1500),
  filter: new AlignmentFilter(),
  recorder: null as ReturnType<typeof setInterval> | null,
  lastFrameAt: 0,
  /** VRChat render → window capture arrival; pairs a block with the headset pose it was drawn at. */
  latencyMs: 50,
  frames: 0,
  unpaired: 0,
  lastTiltDeg: null as number | null,
  lastHeadSpeed: null as { metersPerSecond: number; degreesPerSecond: number } | null,
  lastDecodeMs: 0,
  worldScale: null as number | null,
  points: new Float32Array(0),
  debugFrame: null as Pick<VrcDepthFramePayload, "receivedAt" | "header"> | null,
  debugSnapshot: null as VrcDepthDebugFrame | null,
  /** The accumulated scan (VRChat world space) and when it last integrated / rebuilt. */
  scan: new VoxelMap(),
  /** Debug: the accumulated scan needs the full grid decoded on the CPU every frame. Off by default. */
  scanEnabled: false,
  /** Blocks carry the avatar's own head depth camera: VRChat's camera needn't follow the head. */
  depthCamera: false,
  scanIntegratedAt: 0,
  scanBuiltAt: 0,
  scanBuiltRevision: -1,
  /** VRChat's Stream camera pinned ahead of the headset (headCamera.ts); opt-in. */
  headCamera: {
    enabled: false,
    offsetMeters: DEFAULT_HEAD_CAMERA_OFFSET,
    control: null as DirectCameraControl | null,
    lastSentAt: 0,
    sent: 0,
    /** Stream mode + zoom re-asserted while nothing decodes (`assertHeadCameraMode`). */
    modeTimer: null as ReturnType<typeof setInterval> | null,
    modeSent: 0,
    lastError: null as string | null,
  },
};
const VRC_DEPTH_IDLE_MS = 1500;
/** What the intake last heard webxr wants on the wire, and when (re-sent now and then). */
const vrcDepthWire = { colors: null as boolean | null, sentAt: 0 };
const VRC_DEPTH_WIRE_REFRESH_MS = 2000;

/**
 * VRChat's depth decoded where the headset draws it (`headsetDepthSource.ts`,
 * `markdown/vrchat-depth/cpu-gpu-audit.md`): this render thread binds VRChat's window itself, the
 * occluder decodes depth from it on the GPU, and only the header comes back to the CPU. Holds the
 * intake's capture lease as the headset source, so no helper or ffmpeg capture runs for VR.
 */
const vrcDepthHeadset = {
  /** `SETVRCDEPTHOPTIONS { headsetDecode }`; off falls back to frames relayed by the intake. */
  enabled: true,
  /** The intake reports depth running (`VRCDEPTHINTAKE`). */
  running: false,
  intake: null as string | null,
  source: null as HeadsetDepthSource | null,
  /** The frame the occluder draws: its header (camera pose) and its block in the shown texture. */
  shown: null as { header: DepthFrameHeader; block: DepthForegroundBlock } | null,
  /** VRChat's playspace scale from the intake (`VRCDEPTHSCALE`). */
  reportedScale: null as number | null,
  /** The latest decoded header, for the intake's block fit (camera size). */
  lastHeader: null as DepthFrameHeader | null,
  leaseHeld: false,
  lastClaimAt: 0,
  lastHeartbeatAt: 0,
  lastError: null as string | null,
};
/** Samples a side of the GPU occluder grid (as the wire grid). */
const VRC_DEPTH_GRID = 128;
/** Tracking metres the occluder sits behind VRChat's surfaces (as `VrcDepthOccluder`). */
const VRC_DEPTH_OCCLUDER_BIAS = 0.02;
/** The headset source counts as live while it decoded a frame this recently. */
const HEADSET_FRESH_MS = 1000;
const HEADSET_CLAIM_EVERY_MS = 5000;
const HEADSET_HEARTBEAT_MS = 1000;
const headsetScratch = {
  m: new THREE.Matrix4(),
  p: new THREE.Vector3(),
  q: new THREE.Quaternion(),
  s: new THREE.Vector3(),
};
type ActorTarget = Parameters<typeof PostMan.PostMessage>[0]["target"];

function headsetDepthActive(): boolean {
  const source = vrcDepthHeadset.source;
  return source != null && Date.now() - source.lastFrameAt < HEADSET_FRESH_MS;
}

function headsetOwner(): string {
  return `${state.id}:headset`;
}

/** Once per headset frame on the render thread, before the eyes draw. */
function tickHeadsetDepth(): void {
  const h = vrcDepthHeadset;
  if (!(h.enabled && h.running)) {
    if (h.source) stopHeadsetDepth();
    return;
  }
  try {
    h.source ??= new HeadsetDepthSource();
    h.source.cpuGrid = vrcDepthDebugStore.enabled() || vrcDepth.scanEnabled ? VRC_DEPTH_GRID : 0;
    const frame = h.source.tick();
    if (frame) {
      h.lastHeader = frame.header;
      handleDepthFrame({
        receivedAt: frame.receivedAt,
        decodeMs: frame.decodeMs,
        header: frame.header,
        width: frame.width,
        height: frame.height,
        depth: frame.depth,
        rgba: null,
        worldScale: h.reportedScale,
      });
      if (frame.block) h.shown = { header: frame.header, block: frame.block };
    }
    updateHeadsetOccluder();
    keepHeadsetLease();
  } catch (error) {
    // GL or X trouble on the render thread: stop rather than fail every frame.
    h.lastError = error instanceof Error ? error.stack ?? error.message : String(error);
    log.error("headset depth source stopped: {error}", { error: h.lastError });
    stopHeadsetDepth();
    h.enabled = false;
  }
}

function updateHeadsetOccluder(): void {
  const h = vrcDepthHeadset;
  const overlay = state.raylibOverlayRaylib;
  const alignment = vrcDepth.filter.get();
  const shown = h.shown;
  if (
    shown == null || alignment == null || !vrcDepthDebugStore.occlusion() || !headsetDepthActive()
  ) {
    vrcDepthDebugStore.setGpuOcclusion(false);
    overlay?.setDepthOccluder(null);
    return;
  }
  vrcDepthDebugStore.setGpuOcclusion(true);
  if (!overlay) return;
  const view = applyWorldToTracking(alignment, cameraWorldPose(shown.header));
  const { m, p, q, s } = headsetScratch;
  m.compose(p.fromArray(view.position), q.fromArray(view.quaternion), s.setScalar(alignment.scale));
  overlay.setDepthOccluder({
    block: shown.block,
    cameraToTracking: m.elements,
    projection: shown.header.projection,
    grid: VRC_DEPTH_GRID,
    biasCameraUnits: VRC_DEPTH_OCCLUDER_BIAS / alignment.scale,
  });
}

/**
 * The intake's capture lease as the headset source: while held the intake runs no other capture
 * for VR; heartbeats carry decode health for its block calibration. The debug view may take the
 * lease (it captures for itself); this source keeps running and claims again later.
 */
function keepHeadsetLease(): void {
  const h = vrcDepthHeadset;
  const source = h.source;
  if (!h.intake || !source) return;
  const target = h.intake as ActorTarget;
  const now = Date.now();
  if (!h.leaseHeld && now - h.lastClaimAt >= HEADSET_CLAIM_EVERY_MS) {
    h.lastClaimAt = now;
    (PostMan.PostMessage({
      target,
      type: "CLAIMDEPTHCAPTURE",
      payload: { owner: headsetOwner(), background: true, headset: true },
    }, true) as Promise<unknown>).then((reply) => {
      h.leaseHeld = reply != null && !(reply as { __actorError?: unknown }).__actorError;
    }).catch(() => (h.leaseHeld = false));
  }
  if (h.leaseHeld && now - h.lastHeartbeatAt >= HEADSET_HEARTBEAT_MS) {
    h.lastHeartbeatAt = now;
    const capture = source.capture?.status() ?? null;
    (PostMan.PostMessage({
      target,
      type: "EXTERNALDEPTHHEARTBEAT",
      payload: {
        owner: headsetOwner(),
        stream: {
          running: capture != null,
          window: capture?.window ?? null,
          frames: capture?.damages ?? 0,
          restarts: 0,
          lastError: source.openError,
        },
        metrics: {
          decodeMs: source.decodeMs,
          lastFailure: source.lastFailure ?? source.openError,
          failures: source.failures,
          repeats: source.repeats,
          decoded: source.decoded,
          lastFrameAt: source.lastFrameAt || null,
          camera: h.lastHeader
            ? { width: h.lastHeader.screenWidth, height: h.lastHeader.screenHeight }
            : null,
        },
      },
    }, true) as Promise<unknown>).then((reply) => {
      if (reply === false) h.leaseHeld = false;
    }).catch(() => {});
  }
}

function stopHeadsetDepth(): void {
  const h = vrcDepthHeadset;
  h.source?.dispose();
  h.source = null;
  h.shown = null;
  state.raylibOverlayRaylib?.setDepthOccluder(null);
  vrcDepthDebugStore.setGpuOcclusion(false);
  if (h.leaseHeld && h.intake) {
    PostMan.PostMessage({
      target: h.intake as ActorTarget,
      type: "RELEASEDEPTHCAPTURE",
      payload: { owner: headsetOwner() },
    });
  }
  h.leaseHeld = false;
}

function headsetDepthStatus() {
  const h = vrcDepthHeadset;
  return {
    enabled: h.enabled,
    running: h.running,
    active: headsetDepthActive(),
    leaseHeld: h.leaseHeld,
    occluding: vrcDepthDebugStore.gpuOcclusion(),
    lastError: h.lastError,
    source: h.source?.status() ?? null,
  };
}

/** Colours cost half of each frame's wire; only the debug mesh and the scan use them. */
function requestVrcDepthWire(source: string | undefined): void {
  if (!source) return;
  const colors = vrcDepthDebugStore.enabled() || vrcDepth.scanEnabled;
  const now = Date.now();
  if (colors === vrcDepthWire.colors && now - vrcDepthWire.sentAt < VRC_DEPTH_WIRE_REFRESH_MS) {
    return;
  }
  vrcDepthWire.colors = colors;
  vrcDepthWire.sentAt = now;
  PostMan.PostMessage({
    target: source as Parameters<typeof PostMan.PostMessage>[0]["target"],
    type: "VRCDEPTHWANTS",
    payload: { colors },
  });
}
/**
 * The name shared-scene participants see for us (grab locks, laser labels): our VRChat display
 * name from peers, else the host name (displayDelegate's default).
 */
async function refreshParticipantName(peers: string | null | undefined): Promise<void> {
  if (!peers) return;
  try {
    const status = await PostMan.PostMessage({
      target: peers as ActorId,
      type: "STATUS",
      payload: null,
    }, true) as { self?: { displayName?: string } | null } | null;
    if (status?.self?.displayName) setLocalParticipantName(status.self.displayName);
  } catch { /* peers is not up; keep the current name */ }
}
/** Head camera pose updates: one per headset frame at 90 Hz. */
const HEAD_CAMERA_INTERVAL_MS = 1000 / 90;
const HEAD_CAMERA_MODE_RETRY_MS = 2000;
/** `/usercamera/Mode`: Stream, the mode the depth block renders in. */
const VRC_CAMERA_MODE_STREAM = 2;
/** VRChat's OSC input (the same port `blockLayout.ts` sends avatar parameters to). */
const VRCHAT_OSC_ENDPOINT = { hostname: "127.0.0.1", port: 9000 };
const VRC_DEPTH_SCAN_INTEGRATE_MS = 100;
const VRC_DEPTH_SCAN_BUILD_MS = 250;

/** sRGB byte → linear 0..1 (Three's vertex colours are linear). */
const SRGB_TO_LINEAR = new Float32Array(256).map((_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
});
/** Pairings while the head moves faster than this mix two poses; they only refine slowly. */
const VRC_DEPTH_STILL_METERS_PER_SECOND = 0.3;
const VRC_DEPTH_STILL_DEGREES_PER_SECOND = 45;

function recordVrcDepthHmd(): void {
  if (Date.now() - vrcDepth.lastFrameAt > VRC_DEPTH_IDLE_MS) {
    stopVrcDepth();
    return;
  }
  const hmd = trackedPose(state.host?.getDirectOpenVrInputs().hmd ?? null);
  if (hmd) vrcDepth.history.push(Date.now(), hmd);
  if (hmd) pinHeadCamera(hmd);
}

/** Moves VRChat's Stream camera ahead of the headset, at most at headset rate. */
function pinHeadCamera(hmd: TrackedPose): void {
  const camera = vrcDepth.headCamera;
  const alignment = vrcDepth.filter.get();
  const now = performance.now();
  if (
    !camera.enabled || vrcDepth.depthCamera || !alignment ||
    now - camera.lastSentAt < HEAD_CAMERA_INTERVAL_MS
  ) return;
  camera.lastSentAt = now;
  const control = headCameraControl();
  // `/usercamera/Pose` turns Flying on, which takes the player's locomotion: release it each time.
  control.sendPose(headCameraPose(hmd, alignment, camera.offsetMeters))
    .then(() => control.release())
    .then(() => {
      camera.sent++;
    })
    .catch((error) => {
      camera.lastError = String(error);
    });
}

function headCameraControl(): DirectCameraControl {
  return vrcDepth.headCamera.control ??= new DirectCameraControl(VRCHAT_OSC_ENDPOINT);
}

/**
 * While no block decodes, keeps the open camera in Stream mode at its widest zoom: the block only
 * shows in Stream. VRChat's camera has to be opened by hand once (OSC can't open it).
 */
function assertHeadCameraMode(): void {
  const camera = vrcDepth.headCamera;
  if (!camera.enabled || Date.now() - vrcDepth.lastFrameAt < VRC_DEPTH_IDLE_MS) return;
  const control = headCameraControl();
  control.sendMode(VRC_CAMERA_MODE_STREAM)
    .then(() => control.sendZoom(HEAD_CAMERA_ZOOM))
    .then(() => {
      camera.modeSent++;
    })
    .catch((error) => {
      camera.lastError = String(error);
    });
}

function setHeadCamera(enabled: boolean, offsetMeters?: number): void {
  const camera = vrcDepth.headCamera;
  if (typeof offsetMeters === "number" && offsetMeters >= 0 && offsetMeters <= 1) {
    camera.offsetMeters = offsetMeters;
  }
  camera.enabled = enabled;
  vrcDepthDebugStore.setHeadCameraPinned(enabled);
  if (enabled && camera.modeTimer == null) {
    assertHeadCameraMode();
    camera.modeTimer = setInterval(assertHeadCameraMode, HEAD_CAMERA_MODE_RETRY_MS);
  }
  if (!enabled && camera.modeTimer != null) {
    clearInterval(camera.modeTimer);
    camera.modeTimer = null;
  }
  if (!enabled && camera.control) {
    const control = camera.control;
    camera.control = null;
    void control.release().finally(() => control.close());
  }
}

function stopVrcDepth(): void {
  vrcDepth.debugFrame = null;
  if (vrcDepth.recorder != null) clearInterval(vrcDepth.recorder);
  vrcDepth.recorder = null;
  vrcDepth.filter.reset();
  vrcDepthDebugStore.setMesh(null);
  vrcDepthDebugStore.setLines([]);
  // The scan stays: it is in VRChat world space and still valid when blocks come back.
  vrcCameraTracker.clearDepthBlockPose();
}

/** One decoded depth block: from the intake's wire, or from the headset source on this thread. */
type DecodedDepthFrame = {
  receivedAt: number;
  decodeMs: number;
  header: DepthFrameHeader;
  width: number;
  height: number;
  /** Nearest-sampled grid in metres, or null when only the header was decoded. */
  depth: Float32Array | null;
  /** sRGB colour per sample, RGBA (alpha 0 = none), when sent. */
  rgba: Uint8Array | null;
  worldScale: number | null;
};

/** A frame relayed by the intake (`VRCDEPTHFRAME`): the path when the headset source isn't live. */
function onVrcDepthFrame(payload: VrcDepthFramePayload): void {
  if (payload.source) vrcDepthHeadset.intake = payload.source;
  // The headset source reads VRChat's window itself; a relayed frame (the debug view's) is older.
  if (headsetDepthActive()) return;
  requestVrcDepthWire(payload.source);
  handleDepthFrame({
    receivedAt: payload.receivedAt,
    decodeMs: payload.decodeMs,
    header: payload.header,
    width: payload.width,
    height: payload.height,
    depth: payloadDepth(payload),
    rgba: payload.colorBase64 ? decodeBytesBase64(payload.colorBase64) : null,
    worldScale: payload.worldScale,
  });
}

function handleDepthFrame(frame: DecodedDepthFrame): void {
  vrcDepth.debugFrame = { receivedAt: frame.receivedAt, header: frame.header };
  const now = Date.now();
  vrcDepth.lastFrameAt = now;
  vrcDepth.frames++;
  vrcDepth.depthCamera = (frame.header.flags & FLAG_DEPTH_CAMERA) !== 0;
  vrcDepth.lastDecodeMs = frame.decodeMs;
  if (vrcDepth.recorder == null) {
    vrcDepth.recorder = setInterval(recordVrcDepthHmd, 5);
    recordVrcDepthHmd();
  }
  const header = frame.header;
  const head = headWorldPose(header);
  const camera = cameraWorldPose(header);
  const renderedAt = frame.receivedAt - vrcDepth.latencyMs;
  const hmd = vrcDepth.history.at(renderedAt);
  // Tracking metres per world metre: VRChat shrinks or grows the playspace to the avatar.
  const trackingScale = frame.worldScale ? 1 / frame.worldScale : 1;
  if (hmd == null) {
    vrcDepth.unpaired++;
  } else {
    const fit = alignHead(head, hmd, trackingScale);
    vrcDepth.lastTiltDeg = fit.tiltDeg;
    vrcDepth.lastHeadSpeed = vrcDepth.history.speed(renderedAt);
    const still = vrcDepth.lastHeadSpeed != null &&
      vrcDepth.lastHeadSpeed.metersPerSecond < VRC_DEPTH_STILL_METERS_PER_SECOND &&
      vrcDepth.lastHeadSpeed.degreesPerSecond < VRC_DEPTH_STILL_DEGREES_PER_SECOND;
    if (still || vrcDepth.filter.get() == null) vrcDepth.filter.push(fit);
  }
  const alignment = vrcDepth.filter.get();
  if (alignment == null) return;
  vrcDepth.worldScale = frame.worldScale;
  // PetPlay's objects take VRChat's lighting at the wearer (environmentLighting.ts).
  if (header.lighting) {
    setEnvironmentLighting(environmentFromRecord(header.lighting, alignment, now));
  }
  vrcCameraTracker.setDepthBlockPose(camera, alignment, vrcDepthFovYDeg(header), now);
  vrcDepthDebugStore.setScanAlignment(alignment);

  // The debug mesh: depth → the view's space → VRChat world → tracking.
  // The headset source sends no grid unless the debug mesh or the scan asked for one
  // (`HeadsetDepthSource.cpuGrid`).
  const depth = frame.depth;
  if (depth == null) {
    vrcDepthDebugStore.setLines(vrcDepthDebugLines(frame, alignment));
    return;
  }
  const count = frame.width * frame.height;
  if (vrcDepth.points.length !== count * 3) vrcDepth.points = new Float32Array(count * 3);
  const points = unprojectDepth(
    depth,
    frame.width,
    frame.height,
    header.projection,
    vrcDepth.points,
  );
  const view = applyWorldToTracking(alignment, camera);
  const q = view.quaternion;
  const positions = new Float32Array(count * 3);
  for (let k = 0; k < count; k++) {
    const x = points[k * 3], y = points[k * 3 + 1], z = points[k * 3 + 2];
    if (Number.isNaN(x)) {
      positions[k * 3] = positions[k * 3 + 1] = positions[k * 3 + 2] = NaN;
      continue;
    }
    // Rotate by q (v' = v + 2w(u×v) + 2u×(u×v)), then translate.
    const ux = q[0], uy = q[1], uz = q[2], w = q[3];
    const cx = uy * z - uz * y, cy = uz * x - ux * z, cz = ux * y - uy * x;
    const ccx = uy * cz - uz * cy, ccy = uz * cx - ux * cz, ccz = ux * cy - uy * cx;
    const sc = alignment.scale;
    positions[k * 3] = sc * (x + 2 * (w * cx + ccx)) + view.position[0];
    positions[k * 3 + 1] = sc * (y + 2 * (w * cy + ccy)) + view.position[1];
    positions[k * 3 + 2] = sc * (z + 2 * (w * cz + ccz)) + view.position[2];
  }
  // Linear colours per sample (NaN = none), for the live mesh and the scan.
  let colors: Float32Array | null = null;
  if (frame.rgba) {
    const rgba = frame.rgba;
    colors = new Float32Array(count * 3);
    for (let k = 0; k < count; k++) {
      if (rgba[k * 4 + 3] === 0) {
        colors[k * 3] = colors[k * 3 + 1] = colors[k * 3 + 2] = NaN;
        continue;
      }
      colors[k * 3] = SRGB_TO_LINEAR[rgba[k * 4]];
      colors[k * 3 + 1] = SRGB_TO_LINEAR[rgba[k * 4 + 1]];
      colors[k * 3 + 2] = SRGB_TO_LINEAR[rgba[k * 4 + 2]];
    }
  }
  vrcDepthDebugStore.setMesh({
    width: frame.width,
    height: frame.height,
    positions,
    depth,
    colors,
    origin: view.position,
  });
  vrcDepth.debugSnapshot = {
    receivedAt: frame.receivedAt,
    header,
    alignment,
    mesh: vrcDepthDebugStore.rawMesh()!,
  };
  if (vrcDepth.scanEnabled && now - vrcDepth.scanIntegratedAt >= VRC_DEPTH_SCAN_INTEGRATE_MS) {
    vrcDepth.scanIntegratedAt = now;
    vrcDepth.scan.integrate({
      cameraPosition: camera.position,
      cameraQuaternion: camera.quaternion,
      points,
      depth,
      width: frame.width,
      height: frame.height,
      projection: header.projection,
      colors,
      now,
    });
  }
  if (
    now - vrcDepth.scanBuiltAt >= VRC_DEPTH_SCAN_BUILD_MS &&
    vrcDepth.scan.revision !== vrcDepth.scanBuiltRevision
  ) {
    vrcDepth.scanBuiltAt = now;
    vrcDepth.scanBuiltRevision = vrcDepth.scan.revision;
    // World space: the scene places the mesh with the alignment (`setScanAlignment`).
    const surfels = vrcDepth.scan.buildSurfels({ yawRad: 0, scale: 1, translation: [0, 0, 0] });
    vrcDepthDebugStore.setScan(vrcDepth.scanEnabled || surfels.count ? surfels : null);
  }
  vrcDepthDebugStore.setLines(vrcDepthDebugLines(frame, alignment));
}

function vrcDepthDebugLines(
  payload: DecodedDepthFrame,
  alignment: { yawRad: number; scale: number; translation: [number, number, number] },
): string[] {
  const f = (v: number, digits = 2) => v.toFixed(digits);
  const vec = (v: ArrayLike<number>) => `${f(v[0])} ${f(v[1])} ${f(v[2])}`;
  const h = payload.header;
  const speed = vrcDepth.lastHeadSpeed;
  return [
    `depth ${payload.width}x${payload.height}  decode ${f(payload.decodeMs, 0)} ms  ` +
    `age ${
      Date.now() - payload.receivedAt
    } ms  frames ${vrcDepth.frames}  unpaired ${vrcDepth.unpaired}`,
    `camera world ${vec([h.viewToWorld[3], h.viewToWorld[7], h.viewToWorld[11]])}  fov ${
      f(vrcDepthFovYDeg(h), 1)
    }`,
    `head world ${vec([h.anchorToWorld[3], h.anchorToWorld[7], h.anchorToWorld[11]])}`,
    `world->tracking yaw ${f(alignment.yawRad * 180 / Math.PI, 1)} deg  t ${
      vec(alignment.translation)
    }  ` +
    `world scale ${payload.worldScale == null ? "unknown (1)" : f(payload.worldScale, 3)}`,
    `tilt ${vrcDepth.lastTiltDeg == null ? "-" : f(vrcDepth.lastTiltDeg, 1)} deg  head ${
      speed ? `${f(speed.metersPerSecond)} m/s ${f(speed.degreesPerSecond, 0)} deg/s` : "-"
    }  latency ${vrcDepth.latencyMs} ms`,
  ];
}

function vrcDepthSyncStatus() {
  return {
    active: vrcDepth.recorder != null,
    frames: vrcDepth.frames,
    unpaired: vrcDepth.unpaired,
    latencyMs: vrcDepth.latencyMs,
    alignment: vrcDepth.filter.get(),
    worldScale: vrcDepth.worldScale,
    scan: {
      enabled: vrcDepth.scanEnabled,
      cells: vrcDepth.scan.cells.size,
      voxelMeters: vrcDepth.scan.cellSize,
    },
    tiltDeg: vrcDepth.lastTiltDeg,
    headSpeed: vrcDepth.lastHeadSpeed,
    lines: vrcDepthDebugStore.lines(),
  };
}

function trackedPose(
  pose: { position: Float32Array; quaternion: Float32Array } | null,
): TrackedPose | null {
  if (pose == null) return null;
  return {
    position: [pose.position[0], pose.position[1], pose.position[2]],
    quaternion: [pose.quaternion[0], pose.quaternion[1], pose.quaternion[2], pose.quaternion[3]],
  };
}

const CAMERA_NOTICE_ID = "vrc-camera-calibration";

function reportVrcCameraCalibration(
  calibration: ReturnType<VrcCameraTracker["finishCalibration"]>,
): void {
  const status = vrcCameraTracker.status();
  if (calibration == null) {
    // The toast tells the user; a warning here would be a second notice of the same.
    log.info("vrc camera {error}", { error: status.lastError ?? "calibration failed" });
    pushToast({
      title: "Camera calibration failed",
      content: status.lastError ?? "",
      tone: "error",
      hud: { id: CAMERA_NOTICE_ID },
    });
    return;
  }
  const rmsCm = (calibration.rmsErrorMeters * 100).toFixed(1);
  log.info(
    "vrc camera calibrated: hand={hand} rms={rmsCm}cm scale={scale} yaw={yawDeg}deg samples={samples}",
    {
      hand: calibration.hand,
      rmsCm: Number(rmsCm),
      scale: Number(calibration.scale.toFixed(3)),
      yawDeg: Number((calibration.yawRad * 180 / Math.PI).toFixed(1)),
      samples: calibration.samples,
    },
  );
  const rough = calibration.rmsErrorMeters > VRC_CAMERA_CALIBRATION_WARN_RMS_METERS;
  pushToast({
    title: rough ? "Camera calibration is rough" : "Camera calibrated",
    content: `${calibration.hand} hand, ${rmsCm} cm error${
      rough ? " - try again, turning slowly" : ""
    }`,
    tone: rough ? "warning" : "info",
    hud: { id: CAMERA_NOTICE_ID, ...(rough ? {} : { icon: "✅" }) },
  });
}

/** Without VR hardware (`--novr`) or with a desktop view there is always someone to see it. */
setPictureSource(() => {
  if (Deno.args.includes("--novr")) return true;
  for (const view of state.views.values()) if (!view.ownsTracking) return true;
  return state.renderOwner
    ? rendererShows(state.renderOwner, state.renderOwnerStatus as RendererPicture | null)
    : state.uploadedFrames > 0;
});

function getWebXrViewsStatus() {
  return [...state.views.entries()].map(([actorId, view]) => ({
    actorId,
    label: view.label,
    cameraControl: view.cameraControl,
    sent: view.sent,
    acked: view.acked,
    dropped: view.dropped,
    inFlight: view.inFlight,
    inFlightCount: view.credit.inFlight,
    expiredReceipts: view.credit.expired,
    lastAckAt: view.lastAckAt,
    compactWire: view.compactWire,
    lastWireBytes: view.lastWireBytes,
    lastEncodeMs: view.lastEncodeMs,
    ownsTracking: view.ownsTracking,
    unchangedSkipped: view.unchangedSkipped,
  }));
}

/**
 * Union of every asset batch emitted since start, keyed by asset id.
 *
 * Raythree's extractor emits `assets` as a **delta** since its previous call, so
 * a view that registers later would receive instance lists with no geometry or
 * material behind them and draw nothing. The union is what the in-worker
 * renderer's asset cache already holds, and it is what a new view needs before
 * its first real frame.
 */
const viewAssetCache = new OverlayAssetCache();
/** Headset-only debug meshes never need to cross the recording-view transport. */
const cameraHiddenGeometryIds = new Set<number>();
let viewDeliveryError: string | null = null;

function rememberViewAssets(batch: AssetBatch): void {
  viewAssetCache.remember(batch);
}

/**
 * Hands one extracted frame to each registered view.
 *
 * A payload is a snapshot of per-frame buffers that the extractor reuses in
 * place, so nothing is retained here: a view with a frame in flight simply drops
 * this one (`dropped`) and receives the next extraction after its ack. At the
 * pump's rate against a window that renders in a few milliseconds, that is the
 * same coalescing the old out-of-process overlay relied on, without holding an
 * aliased payload across frames.
 */
function publishRaythreeFrameToViews(
  payload: WebXRRaythreeRenderPayload,
  background: [number, number, number, number],
): void {
  for (const instance of payload.leftEye.frame.instances) {
    if ((instance as typeof instance & { vrcCameraHidden?: boolean }).vrcCameraHidden) {
      cameraHiddenGeometryIds.add(instance.geometryId);
    }
  }
  // Once a delta is rejected, later snapshots cannot be dependency-complete. Require a
  // producer restart rather than resume with references to the discarded asset.
  if (viewDeliveryError) return;
  // Accumulate unconditionally: a view that registers later needs the assets
  // that were emitted (and consumed by the in-worker renderer) before it existed.
  try {
    rememberViewAssets(payload.leftEye.assets);
  } catch (error) {
    viewDeliveryError = String(error);
    return;
  }
  activeSceneStream()?.publish(
    payload,
    viewAssetCache,
    state.host?.getScene() ?? null,
    state.displayOverlayHostActor,
  );
  if (state.views.size === 0) {
    return;
  }
  // Scenes differing only in state a tracking-owning view replaces itself are not resent.
  let fingerprint: number | undefined;
  for (const [actorId, view] of state.views) {
    if (view.credit.reclaimExpired() > 0) view.inFlight = view.credit.busy;
    if (view.inFlight) {
      view.dropped += 1;
      continue;
    }
    if (view.ownsTracking) {
      fingerprint ??= fingerprintScene(payload, viewAssetCache.version);
      if (
        fingerprint === view.lastFingerprint &&
        performance.now() - view.lastSentAt < UNCHANGED_SCENE_KEEPALIVE_MS
      ) {
        view.unchangedSkipped += 1;
        continue;
      }
    }
    const prepared = view.credit.prepare(viewAssetCache);
    if (!prepared) continue;
    view.inFlight = view.credit.busy;
    view.sent += 1;
    view.lastSentSceneFrame = payload.frame.frameCount;
    view.lastFingerprint = fingerprint ?? null;
    view.lastSentAt = performance.now();
    view.primed = true;
    const vrcView = view.camera === "vrc";
    const extraction = {
      ...(vrcView ? withoutVrcCameraHelpers(payload.leftEye) : payload.leftEye),
      assets: vrcView
        ? {
          ...prepared.assets,
          geometries: prepared.assets.geometries.filter((g) => !cameraHiddenGeometryIds.has(g.id)),
        }
        : prepared.assets,
    };
    const outgoing: WebXRRaythreeRenderPayload = {
      ...payload,
      background: view.label === "projection-renderer" || vrcView ? [0, 0, 0, 0] : background,
      delivery: prepared.delivery,
      leftEye: extraction,
      rightEye: extraction,
      ...(vrcView
        ? {
          vrcCamera: vrcCameraTracker.currentViewPose(),
          vrcDebugLines: vrcDepthDebugStore.lines(),
          vrcDepthAlignment: vrcDepth.filter.get(),
        }
        : {}),
      ...(view.label === "vrc-depth-debug"
        ? {
          vrcDepthDebug: vrcDepth.debugSnapshot,
        }
        : {}),
    };
    if (view.compactWire) {
      const start = performance.now();
      let packet;
      try {
        packet = view.wireEncoder.encode(outgoing);
      } catch (error) {
        viewDeliveryError = String(error);
        return;
      }
      view.lastEncodeMs = performance.now() - start;
      view.lastWireBytes = packet.data.length;
      PostMan.PostMessage({ target: actorId, type: "WEBXRVIEWFRAMEPACKET", payload: packet });
    } else {
      PostMan.PostMessage({ target: actorId, type: "WEBXRVIEWFRAME", payload: outgoing });
    }
  }
}

function getWebXRStatus() {
  const hostStatus = state.host?.getStatus() ?? {
    running: false,
    frameCount: 0,
    xrFps: 0,
    inspected: false,
    lastInspection: null,
    error: null,
    lastLayerInfo: null,
    xrRafMaxIntervalMs: 0,
    xrRafSlowFrameCount: 0,
    vsyncDisplayFramesSkipped: 0,
    desktopViewOffset: state.desktopViewOffset,
  };
  return {
    ...hostStatus,
    passthroughKey: getPassthroughKey(),
    desktopViewControlAllowed: state.desktopViewControlAllowed,
    desktopViewControlEnabled: state.desktopViewControlEnabled,
    desktopViewOffset: state.desktopViewOffset,
    displayMouse: getDisplayMouseDiagnostics(),
    overlayFps: state.overlayFpsCounter.getFps(),
    uploadedFrames: state.uploadedFrames,
    nominalHmdDisplayHz: state.nominalHmdDisplayHz,
    views: getWebXrViewsStatus(),
    independentRenderer: {
      enabled: state.decoupledRenderer,
      actor: state.renderOwner,
      status: state.renderOwnerStatus,
    },
    viewDelivery: {
      assetVersion: viewAssetCache.version,
      bytes: viewAssetCache.bytes,
      error: viewDeliveryError,
    },
    presentation: getPresentationStatus(),
    // The scene's keyboard renders in this worker, so its locale is this worker's.
    keyboardLocale: getKeyboardLocaleInfo(),
    raylib: {
      expected: state.overlayRenderMode === "raylib" ||
        state.overlayRenderMode === "both",
      configured: state.raylibOverlayConfig != null,
      overlayReady: state.raylibOverlay != null,
      rendererReady: state.raylibOverlayRaylib != null,
      pacerReady: state.nativeRaylibPacer != null,
      running: state.overlayRunning,
      stopping: state.stopping,
      lastStatusLogAt: state.raylibOpenVrPacedLastStatusLogAt,
    },
    webgpu: {
      expected: state.overlayRenderMode === "webgpu" ||
        state.overlayRenderMode === "both",
      configured: state.webGpuOverlayConfig != null,
      overlayReady: state.webGpuOverlay != null,
      rendererReady: state.webGpuOverlayGl != null,
    },
  };
}

const BATTERY_POLL_MS = 30_000;
let batteryPoll: ReturnType<typeof setInterval> | null = null;
/** The headset's lens for head-locked UI (`classes/headsetLens.ts`); the lab's eyes change live. */
let lensPoll: ReturnType<typeof setInterval> | null = null;

function publishBatteries(readings: BatteryReadings): void {
  batteryStore.publish(readings);
  if (state.chromeUiActor) {
    PostMan.PostMessage({ target: state.chromeUiActor, type: "SYNCBATTERIES", payload: readings });
  }
}

/** Wrist battery readout and low-battery toasts (`classes/environment/batteryStore.ts`). */
function startBatteryPoll(): void {
  if (batteryPoll != null) return;
  const poll = () => {
    const vr = state.nativeRaylibVrSystem;
    if (vr == null) return;
    try {
      const readings = readOpenVrBatteries(
        vr,
        {
          left: state.nativeRaylibLeftControllerIndex,
          right: state.nativeRaylibRightControllerIndex,
        },
        state.deviceIconResolver,
      );
      publishBatteries(readings);
    } catch (error) {
      log.warning("battery poll failed: {error}", { error });
    }
  };
  // The controller indices resolve over the first frames; a quick first read fills the tile.
  setTimeout(poll, 3_000);
  batteryPoll = setInterval(poll, BATTERY_POLL_MS);
  lensPoll ??= setInterval(() => {
    const vr = state.nativeRaylibVrSystem;
    if (vr == null) return;
    try {
      pollHeadsetLens(vr);
    } catch (error) {
      log.warning("lens poll failed: {error}", { error });
    }
  }, 1_000);
}

async function stopWebXR(processExit = false): Promise<true> {
  // Left set on the early returns below: the worker is terminated after them.
  state.stopping = true;
  if (Deno.build.os === "windows") {
    // Release any held synthetic mouse buttons / modifiers immediately on detach, reload, or exit.
    await releaseWindowsSyntheticDisplayMouseState().catch(() => {});
    await releaseWindowsSyntheticKeyboardState().catch(() => {});
  }
  vrcCameraTracker.clearCalibration();
  vrcCameraSolver.dispose();
  publishVrcCameraStatus();
  await stopRenderOwner(processExit);
  if (batteryPoll != null) {
    clearInterval(batteryPoll);
    batteryPoll = null;
  }
  if (lensPoll != null) {
    clearInterval(lensPoll);
    lensPoll = null;
  }
  stopPresentationWatch();
  log.info("shutdown: stopping overlay loop");
  state.overlayRunning = false;
  if (state.overlayLoop) {
    if (!await waitForWebXrShutdown("overlay loop", state.overlayLoop)) {
      log.warning("overlay loop did not stop; allowing worker termination");
      return true;
    }
  }
  log.info("shutdown: stopping WebXR host");
  if (state.host) {
    if (!await waitForWebXrShutdown("WebXR host", state.host.stop({ processExit }))) {
      log.warning("host did not stop; allowing worker termination");
      return true;
    }
    state.startup = null;
  }
  log.info("shutdown: cleaning WebGPU overlay");
  state.webGpuOverlay?.cleanup();
  state.webGpuOverlay = null;
  state.webGpuOverlayGl?.cleanup();
  state.webGpuOverlayGl = null;
  log.info("shutdown: cleaning OpenVR overlay");
  state.raylibOverlay?.cleanup();
  state.raylibOverlay = null;
  state.raylibProjectionOverlays?.cleanup();
  state.raylibProjectionOverlays = null;
  log.info("shutdown: cleaning Raylib renderer");
  state.raylibOverlayRaylib?.cleanup();
  state.raylibOverlayRaylib = null;
  closeRaylibAudio();
  log.info("shutdown: native cleanup complete");
  state.nativeRaylibPacer = null;
  state.nativeRaylibVrSystem = null;
  state.deviceIconResolver = null;
  state.controllerTipPoseResolver = null;
  state.nativeRaylibLeftControllerIndex = null;
  state.nativeRaylibRightControllerIndex = null;
  state.nativeRaylibDebug = false;
  state.nativeRaylibDebugWithHost = false;
  state.nativeRaylibDebugTraceFirstFrame = false;
  state.disableHostOpenVrInput = false;
  state.raylibBypassRaythree = false;
  state.raylibBypassRaythreeLogged = false;
  state.raylibOpenVrPacedRaythree = false;
  state.raylibOpenVrPacedRaythreeLogged = false;
  state.raylibShadowNoSourceLogged = false;
  state.raylibShadowNoSceneLogged = false;
  state.raylibOpenVrPacedLastStatusLogAt = 0;
  configureInputFocusOverlays(null);
  state.webGpuOverlayConfig = null;
  state.raylibOverlayConfig = null;
  state.lastUploadedHostFrameCount = -1;
  state.lastViewOnlyHostFrameCount = -1;
  state.uploadedFrames = 0;
  state.overlayFpsCounter.reset();
  state.lastOverlayFpsLogAt = 0;
  state.lastPerfLogAt = 0;
  state.uploadMetric.reset();
  state.presentMetric.reset();
  state.frameMetric.reset();
  state.raythreeExtractMetric.reset();
  state.raythreeSceneMatrixMetric.reset();
  state.raythreeLeftEyeMetric.reset();
  state.raythreeRightEyeMetric.reset();
  state.raythreeUiMetric.reset();
  state.raylibHostPrepMetric.reset();
  state.frameStability.reset();
  state.raylibOvrHandlerMetric.reset();
  state.raylibOvrRenderMetric.reset();
  state.raylibOvrOpenvrMetric.reset();
  state.raylibOvrEyeLeftMetric.reset();
  state.raylibOvrEyeRightMetric.reset();
  state.raylibOvrEyeLSyncMetric.reset();
  state.raylibOvrEyeLPrepMetric.reset();
  state.raylibOvrEyeLOpaqueMetric.reset();
  state.raylibOvrEyeLXparentMetric.reset();
  state.raylibOvrEyeLUiMetric.reset();
  state.raylibOvrEyeLUiSortMetric.reset();
  state.raylibOvrEyeLUiPanMetric.reset();
  state.raylibOvrEyeLUiTxtMetric.reset();
  state.raylibOvrEyeLEndMetric.reset();
  state.raylibOvrEyeRSyncMetric.reset();
  state.raylibOvrEyeRPrepMetric.reset();
  state.raylibOvrEyeROpaqueMetric.reset();
  state.raylibOvrEyeRXparentMetric.reset();
  state.raylibOvrEyeRUiMetric.reset();
  state.raylibOvrEyeRUiSortMetric.reset();
  state.raylibOvrEyeRUiPanMetric.reset();
  state.raylibOvrEyeRUiTxtMetric.reset();
  state.raylibOvrEyeREndMetric.reset();
  state.raylibOvrCombineMetric.reset();
  state.raylibOvrSyncMetric.reset();
  state.raylibOvrDrawMetric.reset();
  state.raylibOvrBatchGeoMetric.reset();
  state.raylibOvrBatchMatMetric.reset();
  state.raylibOvrUiPanelCountMetric.reset();
  state.raylibOvrUiTextCountMetric.reset();
  state.raylibOvrUiPanelDrawnMetric.reset();
  state.raylibOvrUiTextDrawnMetric.reset();
  state.nominalHmdDisplayHz = null;
  state.stopping = false;
  return true;
}

function includesRaylibOverlay(mode: OverlayRenderMode): boolean {
  return mode === "raylib" || mode === "both";
}

function includesWebGpuOverlay(mode: OverlayRenderMode): boolean {
  return mode === "webgpu" || mode === "both";
}

/**
 * Base key suffixes this worker claims, in claim order (see the destructuring in
 * `initializeOverlay`).
 */
const WEBXR_OVERLAY_KEY_BASES = ["webgpu", "raylib"] as const;

function buildOverlayName(
  baseName: string | undefined,
  suffix: string,
): string | undefined {
  return baseName ? `${baseName} ${suffix}` : undefined;
}

/** Tells main the renderer's id, so the agent REPL can reach it as `renderer`. */
function announceRenderOwner(): void {
  if (!state.mainActor) return;
  PostMan.PostMessage({
    target: state.mainActor,
    type: "SETRENDEROWNER",
    payload: state.renderOwner,
  });
}

/** Tells `displayOverlayHost` about `overlayRenderOwner` so it can hand off shared display textures. */
function notifyDisplayHostRenderOwner(): void {
  if (!state.displayOverlayHostActor) return;
  try {
    PostMan.PostMessage({
      target: state.displayOverlayHostActor,
      type: "SETRENDEROWNER",
      payload: {
        renderOwner: state.renderOwner,
        nativePanels: state.nativePanelsEnabled,
      },
    });
  } catch {
    // Host may be shutting down.
  }
}

async function startRenderOwner() {
  if (state.renderOwner) return;
  const openXr = state.lastStartPayload?.openXr === true;
  const actor = await PostMan.create(
    openXr ? "./openXrRenderOwner.ts" : "./overlayRenderOwner.ts",
    import.meta.url,
    { worker: "process" },
  );
  const renderOwner = state.renderOwner = resolveActorId(actor);
  if (openXr) {
    installFollowSenders();
    PostMan.PostMessage({
      target: renderOwner,
      type: "SETHMDACTOR",
      payload: state.lastStartPayload?.hmdActor ?? null,
    });
    state.host?.getDirectOpenVrInputSource().useExternalHaptics((hand, pulse) =>
      PostMan.PostMessage({ target: renderOwner, type: "HAPTIC", payload: { hand, pulse } })
    );
  }
  announceRenderOwner();
  const config = state.lastStartPayload;
  const initialPresentMode: "panorama" | "projection" = state.raylibProjectionOverlayEnabled ||
      getSettings().overlayPresentMode !== "panorama"
    ? "projection"
    : "panorama";
  state.raylibProjectionOverlayEnabled = initialPresentMode === "projection";
  state.nativePanelsEnabled = getSettings().overlayPresentMode === "native";
  const startEyeSize = getRaylibNativeEyeSize();
  await PostMan.PostMessage({
    target: state.renderOwner,
    type: "STARTOVERLAYRENDERER",
    payload: {
      webxrTarget: state.id,
      overlayKey: `${config?.overlayKey ?? "petplay.webxr"}.independent.${Deno.pid}`,
      overlayName: config?.overlayName,
      eyeSize: startEyeSize,
      presentMode: initialPresentMode,
      nativePanels: state.nativePanelsEnabled,
      overlayWidthInMeters: config?.overlayWidthInMeters,
      overlayDistance: config?.overlayDistance,
      playspaceAnchor: playspaceFrame.active ? Array.from(playspaceFrame.petplayToRaw) : null,
    },
  }, true);
  renderOwnerEyeSize = startEyeSize;
  notifyDisplayHostRenderOwner();
  // The headset may have been sized while the renderer was starting.
  syncRenderOwnerEyeSize();
  forwardWorldOriginToRenderOwner();
  forwardLaserOffsetsToRenderOwner();
  sceneSources.notify();
  // Eagerly boot & warm-mount the decoupled UI actors at VR session start so opening
  // Settings or interacting with the wrist menu incurs zero stall on `webxr`.
  if (Deno.env.get("PETPLAY_SETTINGS_ACTOR") !== "0") {
    void startSettingsUi();
  }
  if (Deno.env.get("PETPLAY_CHROME_ACTOR") !== "0") {
    void startChromeUi();
  }
}

let applyingRemoteSetting = false;
let settingsUnsubscribe: (() => void) | null = null;
let layoutUnsubscribe: (() => void) | null = null;
let lastWristPoseSentAt = 0;
let lastWristPoseKey = "";
const WRIST_POSE_INTERVAL_MS = 50;
const focusedSecondaryByHand: Record<ArbiterHand, string | null> = {
  left: null,
  right: null,
};
const rayForwardPos = new THREE.Vector3();
const rayForwardQuat = new THREE.Quaternion();
const rayForwardScale = new THREE.Vector3(1, 1, 1);
const rayForwardMat = new THREE.Matrix4();
const rayLaserOffsetMat = new THREE.Matrix4();
const wristGripOffsetMat = new THREE.Matrix4();

function forwardLaserOffsetsToRenderOwner(): void {
  if (!state.renderOwner) return;
  const encode = (hand: "left" | "right"): number[] | null =>
    getLaserOffset(hand) != null ? Array.from(laserOffsetMatrix(hand, rayLaserOffsetMat).elements) : null;
  PostMan.PostMessage({
    target: state.renderOwner,
    type: "SETLASEROFFSETS",
    payload: { left: encode("left"), right: encode("right") },
  });
}

subscribeLaserOffsets(() => {
  forwardLaserOffsetsToRenderOwner();
  const models = { left: getControllerModel("left"), right: getControllerModel("right") };
  if (state.chromeUiActor) {
    PostMan.PostMessage({
      target: state.chromeUiActor,
      type: "SYNCCONTROLLERMODELS",
      payload: models,
    });
  }
  if (state.settingsUiActor) {
    PostMan.PostMessage({
      target: state.settingsUiActor,
      type: "SYNCCONTROLLERMODELS",
      payload: models,
    });
  }
  sceneSources.notify();
});

function secondaryActorForSource(sourceId: string | null): string | null {
  if (sourceId === "settings") return state.settingsUiActor;
  if (sourceId === "chrome") return state.chromeUiActor;
  return sourceId === null ? null : sceneSources.actorOf(sourceId);
}

const sceneSources = new SceneSources(
  () => ({
    renderOwner: rayArbiterTarget(),
    origin: isWorldOriginKnown() ? Array.from(getWorldOriginMatrixElements()) : null,
    headPose: captureSettingsHeadPose(),
    controllerModels: { left: getControllerModel("left"), right: getControllerModel("right") },
    settings: getSettings(),
  }),
  (sourceId) => {
    const target = rayArbiterTarget();
    if (target) PostMan.PostMessage({ target, type: "REMOVEOVERLAYSOURCE", payload: { sourceId } });
    for (const hand of ["left", "right"] as const) {
      if (focusedSecondaryByHand[hand] !== sourceId) continue;
      focusedSecondaryByHand[hand] = null;
      setExternalRayFocus(hand, null);
    }
  },
);
subscribeSettings(() => sceneSources.notify());
let sceneSourcesKnewOrigin = false;
/** Scene sources place things in the world, or in the room while its position is unknown. */
function notifyWorldOriginKnown(): void {
  if (sceneSourcesKnewOrigin === isWorldOriginKnown()) return;
  sceneSourcesKnewOrigin = !sceneSourcesKnewOrigin;
  sceneSources.notify();
}

function captureSettingsHeadPose(): SettingsHeadPose | null {
  const shadow = state.host?.captureShadowFrame();
  if (!shadow) return null;
  return {
    position: [shadow.viewerPosition[0]!, shadow.viewerPosition[1]!, shadow.viewerPosition[2]!],
    quaternion: [
      shadow.viewerQuaternion[0]!,
      shadow.viewerQuaternion[1]!,
      shadow.viewerQuaternion[2]!,
      shadow.viewerQuaternion[3]!,
    ],
  };
}

/** The actor arbitrating ray focus between webxr and the UI actors: the decoupled renderer. */
function rayArbiterTarget(): string | null {
  return state.rayArbiter ?? state.renderOwner;
}

setSplitUiHooks({
  attach: async (arbiter) => {
    await stopChromeUi();
    await stopSettingsUi();
    state.rayArbiter = arbiter;
    webxrGrabLocked.left = webxrGrabLocked.right = false;
    await startChromeUi();
    await startSettingsUi();
    sceneSources.notify();
    return { webxr: state.id, chrome: state.chromeUiActor, settings: state.settingsUiActor };
  },
  detach: async () => {
    await stopChromeUi();
    await stopSettingsUi();
    state.rayArbiter = null;
    sceneSources.notify();
    for (const hand of ["left", "right"] as const) {
      focusedSecondaryByHand[hand] = null;
      setExternalRayFocus(hand, null);
      setOtherActorBehind(hand, null);
    }
  },
});

/** Which hands webxr last told the render owner it holds a grab with. */
const webxrGrabLocked = { left: false, right: false };

/**
 * Locks a hand's ray focus on webxr while webxr holds a grab with it: the arbiter otherwise hands
 * the focus to chromeUi or settingsUi as soon as the ray sweeps across one of them mid-grab, and
 * the held squeeze grabs there too (a display and the wrist menu at once).
 */
function syncWebxrGrabLocks(): void {
  const arbiter = rayArbiterTarget();
  if (!arbiter) return;
  for (const hand of ["left", "right"] as const) {
    const grabbing = isHandGrabbing(hand);
    if (grabbing === webxrGrabLocked[hand]) continue;
    webxrGrabLocked[hand] = grabbing;
    PostMan.PostMessage({
      target: arbiter,
      type: "SETRAYGRABLOCK",
      payload: { hand, sourceId: grabbing ? "webxr" : null, from: "webxr" },
    });
  }
}

function forwardFocusedRayInputToSecondaryActors(): void {
  if (!state.host) return;
  const leftTarget = secondaryActorForSource(focusedSecondaryByHand.left);
  const rightTarget = secondaryActorForSource(focusedSecondaryByHand.right);
  if (!leftTarget && !rightTarget) return;
  const inputs = state.host.getDirectOpenVrInputs();
  for (const hand of ["left", "right"] as const) {
    const target = hand === "left" ? leftTarget : rightTarget;
    if (!target) continue;
    const ctrl = inputs.controllers[hand];
    if (!ctrl) continue;
    const taken = takenHandButtons(hand);
    rayForwardPos.set(ctrl.position[0]!, ctrl.position[1]!, ctrl.position[2]!);
    rayForwardQuat.set(
      ctrl.quaternion[0]!,
      ctrl.quaternion[1]!,
      ctrl.quaternion[2]!,
      ctrl.quaternion[3]!,
    );
    rayForwardMat.compose(rayForwardPos, rayForwardQuat, rayForwardScale);
    if (getLaserOffset(hand) != null) {
      rayForwardMat.multiply(laserOffsetMatrix(hand, rayLaserOffsetMat));
    }
    PostMan.PostMessage({
      target,
      type: "RAYINPUT",
      payload: {
        hand,
        rayMatrix: Array.from(rayForwardMat.elements),
        headMatrix: inputs.hmd ? Array.from(inputs.hmd.matrix) : undefined,
        triggerDown: ctrl.trigger > 0.5 && !taken.trigger,
        triggerValue: taken.trigger ? 0 : ctrl.trigger,
        squeezeDown: ctrl.grab > 0.5 && !taken.squeeze,
        joystickY: ctrl.joystick[1] ?? 0,
        origin: isWorldOriginKnown() ? Array.from(getWorldOriginMatrixElements()) : null,
      },
    });
  }
}

function forwardWristPosesToChromeUi(): void {
  const chromeId = state.chromeUiActor;
  if (!chromeId || !state.host) return;
  const chromeFocused = focusedSecondaryByHand.left === "chrome" ||
    focusedSecondaryByHand.right === "chrome";
  const now = performance.now();
  if (!chromeFocused && now - lastWristPoseSentAt < WRIST_POSE_INTERVAL_MS) return;
  lastWristPoseSentAt = now;

  const inputs = state.host.getDirectOpenVrInputs();
  const hmd = inputs.hmd;
  if (!hmd) return;

  const q = (v: number) => Math.round(v * 200);
  const ctrlKey = (ctrl: { position: Float32Array; quaternion: Float32Array } | null) =>
    ctrl
      ? `${q(ctrl.position[0]!)},${q(ctrl.position[1]!)},${q(ctrl.position[2]!)},${q(ctrl.quaternion[0]!)},${q(ctrl.quaternion[1]!)},${q(ctrl.quaternion[2]!)},${q(ctrl.quaternion[3]!)}`
      : "-";
  const hm = hmd.matrix;
  const desktopDriven = isDesktopDrivenModel(getControllerModel(getSettings().wristMenuHand));
  const poseKey =
    `${desktopDriven ? 1 : 0}|${q(hm[12]!)},${q(hm[13]!)},${q(hm[14]!)},${q(hm[8]!)},${q(hm[9]!)},${q(hm[10]!)}|${ctrlKey(inputs.controllers.left)}|${ctrlKey(inputs.controllers.right)}`;
  // The key is 5 mm coarse, enough for fading. While pointed at, the menu's own hit test must have
  // it where the ray that goes with it was sampled.
  if (!chromeFocused && poseKey === lastWristPoseKey) return;
  lastWristPoseKey = poseKey;

  const gripOffsets = state.host.getRaythreeSceneContext()?.renderGripOffsets;
  const composeHand = (
    hand: "left" | "right",
    ctrl: { position: Float32Array; quaternion: Float32Array } | null,
  ): number[] | null => {
    if (!ctrl) return null;
    rayForwardPos.set(ctrl.position[0]!, ctrl.position[1]!, ctrl.position[2]!);
    rayForwardQuat.set(
      ctrl.quaternion[0]!,
      ctrl.quaternion[1]!,
      ctrl.quaternion[2]!,
      ctrl.quaternion[3]!,
    );
    rayForwardMat.compose(rayForwardPos, rayForwardQuat, rayForwardScale);
    // Match `overlayRenderOwner`'s `${hand}-hand` anchor (target-ray * grip offset) so
    // `FacingVisibility` and `chromeUi`'s internal ray/grab hit tests align with the rendered quad.
    const grip = gripOffsets?.[hand];
    if (grip) {
      wristGripOffsetMat.fromArray(grip);
      rayForwardMat.multiply(wristGripOffsetMat);
    } else {
      rayForwardMat.multiply(controllerGripOffset(hand));
    }
    return Array.from(rayForwardMat.elements);
  };

  PostMan.PostMessage({
    target: chromeId,
    type: "WRISTPOSES",
    payload: {
      headMatrix: Array.from(hmd.matrix),
      leftHandMatrix: composeHand("left", inputs.controllers.left),
      rightHandMatrix: composeHand("right", inputs.controllers.right),
      desktopDriven,
    },
  });
}

function ensureSecondaryUiSubscriptions(): void {
  if (!settingsUnsubscribe) {
    settingsUnsubscribe = subscribeSettings(() => {
      if (applyingRemoteSetting) return;
      const snapshot = getSettings();
      if (state.settingsUiActor) {
        PostMan.PostMessage({
          target: state.settingsUiActor,
          type: "SYNCSETTINGS",
          payload: { snapshot },
        });
      }
      if (state.chromeUiActor) {
        PostMan.PostMessage({
          target: state.chromeUiActor,
          type: "SYNCSETTINGS",
          payload: { snapshot },
        });
      }
    });
  }
  if (!layoutUnsubscribe) {
    layoutUnsubscribe = subscribeWorkspaceLayout(() => {
      const layout = getWorkspaceLayoutSnapshot();
      if (state.settingsUiActor) {
        PostMan.PostMessage({
          target: state.settingsUiActor,
          type: "SYNCWORKSPACESTATE",
          payload: { layout },
        });
      }
      if (state.chromeUiActor) {
        PostMan.PostMessage({
          target: state.chromeUiActor,
          type: "SYNCWORKSPACESTATE",
          payload: { layout },
        });
      }
    });
  }
}

async function startSettingsUi() {
  const arbiter = rayArbiterTarget();
  if (state.settingsUiActor || !arbiter) return;
  try {
    const actor = await PostMan.create("./settingsUi.tsx", import.meta.url);
    const id = resolveActorId(actor);
    state.settingsUiActor = id;
    await PostMan.PostMessage({
      target: id,
      type: "STARTSETTINGSUI",
      payload: {
        webxrTarget: state.id,
        renderOwnerTarget: arbiter,
        settings: getSettings(),
        workspaceLayout: getWorkspaceLayoutSnapshot(),
        controllerModels: {
          left: getControllerModel("left"),
          right: getControllerModel("right"),
        },
      },
    }, true);
    await replayModShell(id);
    setExternalSettingsHandler((nextOpen) => {
      if (state.settingsUiActor) {
        PostMan.PostMessage({
          target: state.settingsUiActor,
          type: "SETSETTINGSOPEN",
          payload: {
            open: nextOpen,
            headPose: nextOpen ? captureSettingsHeadPose() : null,
          },
        });
      }
      if (state.chromeUiActor) {
        PostMan.PostMessage({
          target: state.chromeUiActor,
          type: "SYNCWORKSPACESTATE",
          payload: { settingsOpen: nextOpen },
        });
      }
    });
    ensureSecondaryUiSubscriptions();
    overlayLog.info("settingsUi actor ready (eager-mounted, 0 Hz idle): {id}", { id });
  } catch (error) {
    overlayLog.warn("settingsUi actor failed to start; falling back to in-worker Settings: {error}", {
      error: String(error),
    });
    state.settingsUiActor = null;
    setExternalSettingsHandler(null);
  }
}

async function startChromeUi() {
  const arbiter = rayArbiterTarget();
  if (state.chromeUiActor || !arbiter) return;
  lastWristPoseKey = "";
  lastWristPoseSentAt = 0;
  try {
    const actor = await PostMan.create("./chromeUi.tsx", import.meta.url);
    const id = resolveActorId(actor);
    state.chromeUiActor = id;
    await PostMan.PostMessage({
      target: id,
      type: "STARTCHROMEUI",
      payload: {
        webxrTarget: state.id,
        renderOwnerTarget: arbiter,
        wristMenuActorId: state.lastStartPayload?.wristMenuActor ?? null,
        settings: getSettings(),
        workspaceLayout: getWorkspaceLayoutSnapshot(),
        settingsOpen: isSettingsWindowOpen(),
        desktopDriven: isDesktopDrivenModel(getControllerModel(getSettings().wristMenuHand)),
        controllerModels: {
          left: getControllerModel("left"),
          right: getControllerModel("right"),
        },
      },
    }, true);
    await replayModChrome(id);
    setExternalWristMenuActive(true);
    setToastForwarder((toast) => {
      if (!state.chromeUiActor) return;
      PostMan.PostMessage({
        target: state.chromeUiActor,
        type: "PUSHTOAST",
        payload: toast,
      });
    });
    ensureSecondaryUiSubscriptions();
    overlayLog.info("chromeUi actor ready (eager-mounted, 0 Hz idle): {id}", { id });
  } catch (error) {
    overlayLog.warn("chromeUi actor failed to start; falling back to in-worker WristMenu: {error}", {
      error: String(error),
    });
    state.chromeUiActor = null;
    setExternalWristMenuActive(false);
  }
}

let releaseSettingsKeyboard: (() => void) | null = null;

async function stopSettingsUi(processExit = false) {
  releaseSettingsKeyboard?.();
  releaseSettingsKeyboard = null;
  const id = state.settingsUiActor;
  state.settingsUiActor = null;
  if (focusedSecondaryByHand.left === "settings") {
    focusedSecondaryByHand.left = null;
    setExternalRayFocus("left", null);
  }
  if (focusedSecondaryByHand.right === "settings") {
    focusedSecondaryByHand.right = null;
    setExternalRayFocus("right", null);
  }
  setExternalSettingsHandler(null);
  if (!state.chromeUiActor) {
    settingsUnsubscribe?.();
    settingsUnsubscribe = null;
    layoutUnsubscribe?.();
    layoutUnsubscribe = null;
  }
  if (!id || processExit) return;
  await PostMan.shutdown(id as ActorId).catch(() => {});
}

async function stopChromeUi(processExit = false) {
  const id = state.chromeUiActor;
  state.chromeUiActor = null;
  if (focusedSecondaryByHand.left === "chrome") {
    focusedSecondaryByHand.left = null;
    setExternalRayFocus("left", null);
  }
  if (focusedSecondaryByHand.right === "chrome") {
    focusedSecondaryByHand.right = null;
    setExternalRayFocus("right", null);
  }
  setExternalWristMenuActive(false);
  setToastForwarder(null);
  if (!state.settingsUiActor) {
    settingsUnsubscribe?.();
    settingsUnsubscribe = null;
    layoutUnsubscribe?.();
    layoutUnsubscribe = null;
  }
  if (!id || processExit) return;
  await PostMan.shutdown(id as ActorId).catch(() => {});
}

playspaceFrame.onAnchorChange((anchor) => {
  if (!state.renderOwner) return;
  PostMan.PostMessage({
    target: state.renderOwner,
    type: "SETPLAYSPACEANCHOR",
    payload: anchor ? Array.from(anchor) : null,
  });
});

subscribeSettings(() => {
  const mode = getSettings().overlayPresentMode;
  // Native is projection plus UI panels as their own quads: the panorama combine was ~3/4 of the
  // renderer's GPU time, and the quads already cover what the panorama's sort order was for.
  const wantProjection = mode !== "panorama";
  const wantNative = mode === "native";
  if (state.raylibProjectionOverlayEnabled !== wantProjection) {
    state.raylibProjectionOverlayEnabled = wantProjection;
    if (state.renderOwner) {
      PostMan.PostMessage({
        target: state.renderOwner,
        type: "SETPRESENTMODE",
        payload: wantProjection ? "projection" : "panorama",
      });
    }
  }
  if (state.nativePanelsEnabled !== wantNative) {
    state.nativePanelsEnabled = wantNative;
    notifyDisplayHostRenderOwner();
    if (state.renderOwner) {
      PostMan.PostMessage({
        target: state.renderOwner,
        type: "SETNATIVEPANELS",
        payload: wantNative,
      });
    }
  }
});
async function stopRenderOwner(processExit = false) {
  await stopChromeUi(processExit);
  await stopSettingsUi(processExit);
  const id = state.renderOwner;
  if (!id) return;
  state.renderOwner = null;
  if (!processExit) sceneSources.notify();
  state.renderOwnerStatus = null;
  announceRenderOwner();
  if (state.displayOverlayHostActor && state.desktopSuppressedForProjection) {
    state.desktopSuppressedForProjection = false;
    PostMan.PostMessage({
      target: state.displayOverlayHostActor,
      type: "SETSUPPRESSOVERLAYSFORPROJECTION",
      payload: false,
    });
  }
  if (processExit) {
    state.views.delete(id);
    return;
  }
  try {
    await Promise.race([
      PostMan.PostMessage({ target: id, type: "STOPOVERLAYRENDERER", payload: null }, true),
      wait(3000),
    ]);
  } catch {
    // Already gone (process exit shuts child processes down newest first): nothing to stop.
  } finally {
    state.views.delete(id);
    await PostMan.shutdown(id as ActorId).catch((error) =>
      console.warn(`[webxr] render owner shutdown: ${error}`)
    );
  }
}

async function initializeOverlay(payload: StartWebXRPayload | null) {
  if (!payload?.overlayPointer && !payload?.openXr) return;
  if (state.decoupledRenderer) {
    if ((payload?.overlayRenderMode ?? "raylib") !== "raylib") {
      throw new Error("Decoupled renderer requires raylib-only mode");
    }
    await startRenderOwner();
    return;
  }
  if (!payload.overlayPointer) throw new Error("OpenXR requires the decoupled renderer");
  // Keys are claimed per host process and ghost overlays from dead instances are
  // swept at creation: two running sessions must never fight over one overlay.
  const overlayKeys = payload.overlayKey == null ? null : claimWebXrOverlayKeys(
    WEBXR_OVERLAY_KEY_BASES.map((suffix) => `${payload.overlayKey}.${suffix}`),
  );
  // Order matches WEBXR_OVERLAY_KEY_BASES.
  const webGpuOverlayKey = overlayKeys?.keys[0];
  const raylibOverlayKey = overlayKeys?.keys[1];
  const staleOverlayKeys = overlayKeys?.staleKeys ?? [];

  const overlayMode = payload.overlayRenderMode ?? "raylib";

  if (includesWebGpuOverlay(overlayMode) && !state.webGpuOverlayGl) {
    const { WebXROverlayGl } = await import("../classes/webxrOverlayGl.ts");
    const overlayGl = new WebXROverlayGl();
    overlayGl.initialize(
      buildOverlayName(payload.overlayName, "WebGPU") ??
        "PetPlay WebXR Overlay WebGPU",
    );
    state.webGpuOverlayGl = overlayGl;
    state.webGpuOverlayConfig = {
      overlayPointer: payload.overlayPointer,
      overlayKey: webGpuOverlayKey,
      overlayName: buildOverlayName(payload.overlayName, "WebGPU"),
      overlayWidthInMeters: payload.overlayWidthInMeters,
      overlayDistance: payload.overlayDistance,
      overlayMode: "stereo-panorama",
      sortOrder: 1,
      attachToHmd: true,
      staleKeys: staleOverlayKeys,
    };
  }

  if (includesRaylibOverlay(overlayMode) && !state.raylibOverlayRaylib) {
    const raylibOverlay = new WebXROverlayRaylib();
    const overlayName = buildOverlayName(payload.overlayName, "Raylib") ??
      "PetPlay WebXR Overlay Raylib";
    raylibOverlay.initialize(overlayName);
    state.raylibOverlayRaylib = raylibOverlay;
    state.raylibOverlayConfig = {
      overlayPointer: payload.overlayPointer,
      overlayKey: raylibOverlayKey,
      overlayName,
      overlayWidthInMeters: payload.overlayWidthInMeters,
      overlayDistance: payload.overlayDistance,
      overlayMode: "stereo-panorama",
      sortOrder: 1,
      attachToHmd: true,
      staleKeys: staleOverlayKeys,
    };
    configureInputFocusOverlays(payload.overlayPointer, raylibOverlayKey && `${raylibOverlayKey}.inputfocus`);
    overlayLog.info("raylib overlay running in webxr worker hot loop");
  }
}

/** Tells whoever draws a grabbed item when its carry starts and ends. */
function installFollowSenders(): void {
  setFollowReleaseSender(({ space, pair, smoothing, push }, seq) => {
    // Screens attached to the controller freeze at once, in parallel with the renderer. A
    // two-hand carry keeps them absolute, so there is nothing to freeze there.
    const deviceIndex = pair ? undefined : resolveControllerDeviceFrame(space)?.deviceIndex;
    const hostAnswers = deviceIndex != null && !!smoothing && state.displayOverlayHostActor != null;
    if (deviceIndex != null) {
      const sent = new Set<string>();
      if (state.displayOverlayHostActor) {
        sent.add(state.displayOverlayHostActor);
        // A smoothed screen is presented by the host alone: it answers with where it stopped.
        PostMan.PostMessage({
          target: state.displayOverlayHostActor,
          type: "FOLLOWRELEASE",
          // It reads and answers poses in PetPlay's frame (`anchor`), as the renderer does.
          payload: smoothing
            ? {
              deviceIndex,
              seq,
              replyTo: state.id,
              anchor: playspaceFrame.active ? Array.from(playspaceFrame.petplayToRaw) : null,
              push,
            }
            : { deviceIndex },
        });
      }
      for (const actorId of getFollowReleaseActors()) {
        if (sent.has(actorId)) continue;
        sent.add(actorId);
        PostMan.PostMessage({
          target: actorId,
          type: "FOLLOWRELEASE",
          payload: { deviceIndex },
        });
      }
    }
    if (!state.decoupledRenderer || !state.renderOwner) return hostAnswers;
    PostMan.PostMessage({
      target: state.renderOwner,
      type: "FOLLOWRELEASE",
      payload: { space, pair, seq, smoothing, push },
    });
    return true;
  });
  setFollowStartSender(({ space, pairSpace }) => {
    const anchor = playspaceFrame.active ? Array.from(playspaceFrame.petplayToRaw) : null;
    const sent = new Set<string>();
    if (state.displayOverlayHostActor) {
      sent.add(state.displayOverlayHostActor);
      PostMan.PostMessage({
        target: state.displayOverlayHostActor,
        type: "FOLLOWSTART",
        payload: { space, pairSpace, anchor },
      });
    }
    for (const actorId of getFollowReleaseActors()) {
      if (sent.has(actorId)) continue;
      sent.add(actorId);
      PostMan.PostMessage({
        target: actorId,
        type: "FOLLOWSTART",
        payload: { space, pairSpace, anchor },
      });
    }
    if (state.decoupledRenderer && state.renderOwner) {
      PostMan.PostMessage({
        target: state.renderOwner,
        type: "FOLLOWSTART",
        payload: { space, pairSpace },
      });
    }
  });
}

function initializeNativeRaylibDebug(payload: StartWebXRPayload | null) {
  initializeRaylibOpenVrPacer(payload, "native Raylib debug");
}

function initializeRaylibOpenVrPacer(
  payload: StartWebXRPayload | null,
  label: string,
) {
  if (!payload?.vrSystemPointer) {
    throw new Error(`${label} requires vrSystemPointer`);
  }
  if (state.nativeRaylibPacer && state.nativeRaylibVrSystem) {
    return;
  }
  overlayLog.info("{label} init: creating IVRSystem wrapper", { label });
  const systemPointer = Deno.UnsafePointer.create(
    typeof payload.vrSystemPointer === "bigint"
      ? payload.vrSystemPointer
      : BigInt(payload.vrSystemPointer),
  );
  if (!systemPointer) {
    throw new Error(`invalid vrSystemPointer for ${label}`);
  }
  state.nativeRaylibVrSystem = new OpenVR.IVRSystem(systemPointer);
  const resourcesPointer = payload.vrResourcesPointer != null
    ? Deno.UnsafePointer.create(
      typeof payload.vrResourcesPointer === "bigint"
        ? payload.vrResourcesPointer
        : BigInt(payload.vrResourcesPointer),
    )
    : null;
  state.deviceIconResolver = new OpenVrDeviceIconResolver(systemPointer, resourcesPointer);
  applyHeadsetEyeSize(state.nativeRaylibVrSystem);
  startBatteryPoll();
  if (payload.vrRenderModelsPointer) {
    const renderModelsPointer = Deno.UnsafePointer.create(
      typeof payload.vrRenderModelsPointer === "bigint"
        ? payload.vrRenderModelsPointer
        : BigInt(payload.vrRenderModelsPointer),
    );
    if (renderModelsPointer) {
      state.controllerTipPoseResolver = new OpenVrControllerTipPoseResolver(
        systemPointer,
        renderModelsPointer,
        (index, renderModel, found) =>
          log.info(
            found
              ? "controller index={index} renderModel={renderModel} using standardized /pose/tip"
              : "controller index={index} renderModel={renderModel} has no tip; using legacy target-ray offset",
            { index, renderModel, found },
          ),
      );
    }
  }
  setControllerDeviceFrameResolver(resolveControllerDeviceFrame);
  installFollowSenders();
  applyOpenVrEyeGeometry();
  overlayLog.info("{label} init: creating OpenVR pacer", { label });
  state.nativeRaylibPacer = tryCreateOpenVrOverlayFramePacer(
    payload.vrSystemPointer,
    payload.vrCompositorPointer ?? null,
    true,
    false,
    state.decoupledRenderer ? "fast" : "vsync",
    "raylib-pacer",
  );
  if (!state.nativeRaylibPacer) {
    throw new Error(`failed to create OpenVR pacer for ${label}`);
  }
  if (!state.decoupledRenderer && raylibOverlayFrameSync && payload.overlayPointer) {
    state.nativeRaylibPacer.enableOverlayFrameSync(payload.overlayPointer);
    overlayLog.info("{label} paces on IVROverlay::WaitFrameSync", { label });
  }
  overlayLog.info("{label} init: ready", { label });
}

function ensureWebGpuOverlayForFrame(eyeWidth: number, eyeHeight: number) {
  if (
    state.webGpuOverlay || !state.webGpuOverlayGl || !state.webGpuOverlayConfig
  ) {
    return;
  }

  state.webGpuOverlayGl.ensureTexture(eyeWidth, eyeHeight);
  const nextOverlay = new OpenVrOverlayTexture(
    state.webGpuOverlayConfig.overlayPointer,
  );
  nextOverlay.initialize(state.webGpuOverlayGl.getTextureHandle(), {
    key: state.webGpuOverlayConfig.overlayKey,
    name: state.webGpuOverlayConfig.overlayName,
    widthInMeters: state.webGpuOverlayConfig.overlayWidthInMeters,
    distance: state.webGpuOverlayConfig.overlayDistance,
    mode: state.webGpuOverlayConfig.overlayMode ?? "quad",
    sortOrder: state.webGpuOverlayConfig.sortOrder,
    attachToHmd: state.webGpuOverlayConfig.attachToHmd,
    staleKeys: state.webGpuOverlayConfig.staleKeys,
  });
  state.webGpuOverlay = nextOverlay;
}

function ensureRaylibOverlayForFrame() {
  if (
    state.raylibOverlay || !state.raylibOverlayRaylib ||
    !state.raylibOverlayConfig
  ) {
    return;
  }

  const nextOverlay = new OpenVrOverlayTexture(
    state.raylibOverlayConfig.overlayPointer,
  );
  nextOverlay.initialize(state.raylibOverlayRaylib.getTextureHandle(), {
    key: state.raylibOverlayConfig.overlayKey,
    name: state.raylibOverlayConfig.overlayName,
    widthInMeters: state.raylibOverlayConfig.overlayWidthInMeters,
    distance: state.raylibOverlayConfig.overlayDistance,
    mode: state.raylibOverlayConfig.overlayMode ?? "quad",
    sortOrder: state.raylibOverlayConfig.sortOrder,
    attachToHmd: state.raylibOverlayConfig.attachToHmd,
    flipVertical: false,
    staleKeys: state.raylibOverlayConfig.staleKeys,
  });
  state.raylibOverlay = nextOverlay;
}

type ProjectionFrameMatrices = {
  leftEyeViewMatrix: Float32Array;
  leftEyeProjectionMatrix: Float32Array;
  rightEyeViewMatrix: Float32Array;
  rightEyeProjectionMatrix: Float32Array;
};

/**
 * Wait until `raylibPresentWindow` opens for the frame paced on `vsyncFrameIndex`.
 * @returns false when the window has already closed: the frame must not be presented.
 */
async function awaitProjectionPresentWindow(
  vsyncFrameIndex: bigint | undefined,
  frameStartedMs: number,
): Promise<boolean> {
  const pacer = state.nativeRaylibPacer;
  let phase = pacer?.sampleVsyncPhase();
  if (!pacer || !phase || vsyncFrameIndex == null) return true;
  const window = state.raylibPresentWindow;
  const periodMs = 1000 / (state.nominalHmdDisplayHz ?? 90);
  // Over Steam Link with an app-limited scene app (e.g. VRChat at 34 Hz), `GetTimeSinceLastVsync`
  // reports negative values or values past one HMD period; do not drop frames against that clock.
  if (phase.msSinceVsync < 0 || phase.msSinceVsync >= periodMs) return true;
  const sincePacedVsync = (sample: { msSinceVsync: number; frameIndex: bigint }) =>
    Number(sample.frameIndex - vsyncFrameIndex) * periodMs + sample.msSinceVsync;
  let elapsed = sincePacedVsync(phase);
  state.raylibFrameStartPhase.push([frameStartedMs, elapsed]);
  if (state.raylibFrameStartPhase.length > 2000) state.raylibFrameStartPhase.shift();
  if (elapsed > window.maxMs) {
    state.raylibPresentDropped++;
    return false;
  }
  if (elapsed < window.minMs) {
    if (window.minMs - elapsed > 1.5) await wait(window.minMs - elapsed - 1);
    while (phase && elapsed < window.minMs) {
      phase = pacer.sampleVsyncPhase();
      if (phase) elapsed = sincePacedVsync(phase);
    }
  }
  // A timer wake or scheduler stall can carry the wait past the entire window.
  if (elapsed > window.maxMs) {
    state.raylibPresentDropped++;
    return false;
  }
  if (phase) {
    state.raylibPresentPhase.push([
      phase.msSinceVsync,
      Number(phase.frameIndex - vsyncFrameIndex),
      Number(phase.frameIndex),
      state.compositorTimingProbe ? (pacer.readCompositorFrameTiming(0)?.frameIndex ?? -1) : -1,
    ]);
    if (state.raylibPresentPhase.length > 2000) state.raylibPresentPhase.shift();
  }
  return true;
}

/** Projection mode: the panorama overlay is dropped so the watchdog never re-shows it. */
function presentRaylibProjectionOverlays(
  frame: ProjectionFrameMatrices,
  eyes: { left: number; right: number },
): boolean {
  const config = state.raylibOverlayConfig;
  if (!config) {
    return false;
  }
  dropRaylibOverlayForRecreate("presenting projection overlays");
  if (!state.raylibProjectionOverlays) {
    const overlays = new OpenVrProjectionOverlays(
      config.overlayPointer,
      () => state.nativeRaylibVrSystem?.GetRawZeroPoseToStandingAbsoluteTrackingPose() ?? null,
    );
    overlays.initialize({
      key: `${config.overlayKey}.projection`,
      name: config.overlayName ?? "PetPlay WebXR",
      sortOrder: config.sortOrder,
      staleKeys: config.staleKeys?.map((key) => `${key}.projection`),
    });
    state.raylibProjectionOverlays = overlays;
  }
  return state.raylibProjectionOverlays.present(
    {
      texture: eyes.left,
      viewMatrix: frame.leftEyeViewMatrix,
      projectionMatrix: frame.leftEyeProjectionMatrix,
    },
    {
      texture: eyes.right,
      viewMatrix: frame.rightEyeViewMatrix,
      projectionMatrix: frame.rightEyeProjectionMatrix,
    },
  );
}

function dropRaylibProjectionOverlays(): void {
  if (!state.raylibProjectionOverlays) {
    return;
  }
  state.raylibProjectionOverlays.cleanup();
  state.raylibProjectionOverlays = null;
}

function recordRaylibOverlayMetrics(payload: RaylibOverlayFrameAckPayload) {
  state.raylibOvrHandlerMetric.record(payload.handlerMs);
  state.raylibOvrRenderMetric.record(payload.renderMs);
  state.raylibOvrOpenvrMetric.record(payload.openvrMs);
  state.raylibOvrEyeLeftMetric.record(payload.renderLeftMs);
  state.raylibOvrEyeRightMetric.record(payload.renderRightMs);
  state.raylibOvrEyeLSyncMetric.record(payload.renderLeftSyncMs);
  state.raylibOvrEyeLPrepMetric.record(payload.renderLeftPrepMs);
  state.raylibOvrEyeLOpaqueMetric.record(payload.renderLeftOpaqueMs);
  state.raylibOvrEyeLXparentMetric.record(payload.renderLeftXparentMs);
  state.raylibOvrEyeLUiMetric.record(payload.renderLeftUiMs);
  state.raylibOvrEyeLUiSortMetric.record(payload.renderLeftUiSortPrepMs);
  state.raylibOvrEyeLUiPanMetric.record(payload.renderLeftUiPanelsMs);
  state.raylibOvrEyeLUiTxtMetric.record(payload.renderLeftUiTextMs);
  state.raylibOvrEyeLEndMetric.record(payload.renderLeftEndMs);
  state.raylibOvrEyeRSyncMetric.record(payload.renderRightSyncMs);
  state.raylibOvrEyeRPrepMetric.record(payload.renderRightPrepMs);
  state.raylibOvrEyeROpaqueMetric.record(payload.renderRightOpaqueMs);
  state.raylibOvrEyeRXparentMetric.record(payload.renderRightXparentMs);
  state.raylibOvrEyeRUiMetric.record(payload.renderRightUiMs);
  state.raylibOvrEyeRUiSortMetric.record(payload.renderRightUiSortPrepMs);
  state.raylibOvrEyeRUiPanMetric.record(payload.renderRightUiPanelsMs);
  state.raylibOvrEyeRUiTxtMetric.record(payload.renderRightUiTextMs);
  state.raylibOvrEyeREndMetric.record(payload.renderRightEndMs);
  state.raylibOvrCombineMetric.record(payload.renderCombineMs);
  state.raylibOvrSyncMetric.record(payload.renderSyncMs);
  state.raylibOvrDrawMetric.record(payload.renderDrawMs);
  state.raylibOvrBatchGeoMetric.record(payload.batchGeometries);
  state.raylibOvrBatchMatMetric.record(payload.batchMaterials);
  state.raylibOvrUiPanelCountMetric.record(payload.uiPanelCount);
  state.raylibOvrUiTextCountMetric.record(payload.uiTextCount);
  state.raylibOvrUiPanelDrawnMetric.record(payload.uiPanelDrawn);
  state.raylibOvrUiTextDrawnMetric.record(payload.uiTextDrawn);
}

function buildRaylibModeLabel(): string {
  if (state.overlayRenderMode === "both") {
    return "raylib-ghost+webgpu-scene";
  }
  return "raylib-ghost";
}

function buildWebGpuModeLabel(): string {
  if (state.overlayRenderMode === "both") {
    return "webgpu-scene+raylib-ghost";
  }
  return "webgpu-scene";
}

function logFirstOverlayUpload(
  modeLabel: string,
  width: number,
  height: number,
  outputWidth: number,
  outputHeight: number,
) {
  overlayLog.info("overlay upload started eye={width}x{height} output={outputWidth}x{outputHeight} mode={mode}", {
    width,
    height,
    outputWidth,
    outputHeight,
    mode: modeLabel,
  });
}

async function uploadWebGpuSceneFrame() {
  if (!state.host || !state.webGpuOverlayGl) {
    return false;
  }

  const overlayFrame = await state.host.captureOverlayFrame();
  if (!overlayFrame) {
    return false;
  }

  try {
    ensureWebGpuOverlayForFrame(
      overlayFrame.left.width,
      overlayFrame.left.height,
    );
    if (!state.webGpuOverlay) {
      throw new Error("OpenVR WebGPU overlay not initialized");
    }

    if (state.uploadedFrames === 1) {
      logFirstOverlayUpload(
        buildWebGpuModeLabel(),
        overlayFrame.left.width,
        overlayFrame.left.height,
        overlayFrame.outputWidth,
        overlayFrame.outputHeight,
      );
    }

    const uploadStartedAt = performance.now();
    state.webGpuOverlayGl.uploadStereoFrame(overlayFrame);
    state.uploadMetric.record(performance.now() - uploadStartedAt);

    const presentStartedAt = performance.now();
    if (!state.webGpuOverlay.present()) {
      state.overlayRunning = false;
      overlayLog.error("refusing further WebGPU overlay submissions after InvalidTexture");
      return false;
    }
    state.presentMetric.record(performance.now() - presentStartedAt);
    return true;
  } finally {
    overlayFrame.destroy();
  }
}

function hasAnyOverlayMode(): boolean {
  return includesRaylibOverlay(state.overlayRenderMode) ||
    includesWebGpuOverlay(state.overlayRenderMode);
}

let phoneSettingsOpened = false;

/** Something to see on a phone. Not at start: it opens in front of the head, which has no place yet. */
function openPhoneSettings(): void {
  if (phoneSettingsOpened || !isPhoneView()) return;
  phoneSettingsOpened = true;
  setSettingsWindowOpen(true);
}

/**
 * Extracts the scene for registered views when there is no OpenVR overlay to
 * rasterize it (`--novr`). The overlay is one consumer of the IR, not the thing
 * that drives it, so views must not starve without a runtime. Paced by the host's
 * XR rAF: one extraction per new host frame.
 */
function anyViewAcceptsScene(): boolean {
  let accepts = false;
  for (const view of state.views.values()) {
    if (view.credit.reclaimExpired() > 0) view.inFlight = view.credit.busy;
    if (!view.inFlight) accepts = true;
  }
  return accepts;
}

function publishViewOnlyFrame(force = false): boolean {
  const watched = sceneStreamIsWatched();
  if (!state.host || (state.views.size === 0 && !watched)) return false;
  const frameCount = state.host.getFrameCount();
  if (!force && frameCount <= state.lastViewOnlyHostFrameCount) return false;
  // With every view still owing a receipt the scene would be extracted and encoded only to be
  // dropped; that was a quarter of the worker's garbage. A returned credit republishes the latest
  // frame (WEBXRVIEWFRAMEACK), and a later pump tick still sees this frame as unsent.
  if (!force && !watched && !anyViewAcceptsScene()) return false;
  const sourceFrame = state.host.captureShadowFrame();
  const sceneContext = state.host.getRaythreeSceneContext();
  if (!sourceFrame || !sceneContext) return false;
  openPhoneSettings();
  state.lastViewOnlyHostFrameCount = frameCount;
  syncWebxrGrabLocks();
  // Poses first: the ray is tested against the menu as soon as it arrives.
  forwardWristPosesToChromeUi();
  forwardFocusedRayInputToSecondaryActors();
  const extractStartedAt = performance.now();
  const payload = state.raythreeSceneBridge.buildPayload(sceneContext, sourceFrame);
  state.raythreeExtractMetric.record(performance.now() - extractStartedAt);
  publishRaythreeFrameToViews(payload, getSceneBackgroundColor(sceneContext.scene));
  return true;
}

async function uploadRaylibShadowFrame() {
  if (!state.host || !state.raylibOverlayRaylib) {
    return false;
  }

  if (state.raylibBypassRaythree) {
    if (!state.raylibBypassRaythreeLogged) {
      overlayLog.info("raylib overlay bypassing Raythree extraction/render (native OpenVR debug frame)");
      state.raylibBypassRaythreeLogged = true;
    }
    return await uploadNativeRaylibDebugFrame();
  }

  const prepStartedAt = performance.now();
  let vsyncFrameIndex: bigint | undefined;
  let frameStartedMs = NaN;
  const pacer = state.nativeRaylibPacer;
  const overlayPointer = state.raylibOverlayConfig?.overlayPointer;
  if (
    pacer && overlayPointer &&
    state.raylibOverlayFrameSyncLive !== pacer.isOverlayFrameSyncEnabled()
  ) {
    if (state.raylibOverlayFrameSyncLive) pacer.enableOverlayFrameSync(overlayPointer);
    else pacer.disableOverlayFrameSync();
  }
  if (state.nativeRaylibPacer) {
    const pace = await state.nativeRaylibPacer
      .paceToDisplayAndRefreshPosesYielding();
    state.nativeRaylibPacer.maybeLogFps();
    state.host.applyDirectOpenVrShadowPose(
      state.nativeRaylibPacer.getCachedHmdEmulation(),
    );
    // Single source of OpenVR HMD + controller pose for the entire app. The Raylib
    // debug cube reads from this via `captureShadowPose`; future consumers (r3f /
    // iwer bridge) will read from `host.getDirectOpenVrInputSource()`.
    const leftSelection = getNativeRaylibControllerSelection(
      OpenVR.TrackedControllerRole.TrackedControllerRole_LeftHand,
    );
    const rightSelection = getNativeRaylibControllerSelection(
      OpenVR.TrackedControllerRole.TrackedControllerRole_RightHand,
    );
    state.host.updateDirectOpenVrInputs(
      state.nativeRaylibPacer.getCachedHmdEmulation(),
      leftSelection.pose,
      rightSelection.pose,
      leftSelection.index,
      rightSelection.index,
      leftSelection.rawPose,
      rightSelection.rawPose,
      leftSelection.controllerType,
      rightSelection.controllerType,
      state.nativeRaylibPacer.getLastPredictedSecondsToPhotons(),
    );
    // A frame-sync timeout renders with the index unchanged; the r3f clock then steps a
    // nominal period instead of standing still.
    if (pace.ok && pace.frameIndex !== pace.previousFrameIndex) {
      vsyncFrameIndex = pace.frameIndex;
    }
    const started = state.nativeRaylibPacer.sampleVsyncPhase();
    if (started && vsyncFrameIndex != null) {
      frameStartedMs = Number(started.frameIndex - vsyncFrameIndex) *
          (1000 / (state.nominalHmdDisplayHz ?? 90)) + started.msSinceVsync;
    }
  }
  // The one clock: this frame's poses go through one IWER frame and one r3f advance, and
  // the scene captured below is that advance.
  state.host.stepExternalFrame(vsyncFrameIndex);
  const sourceFrame = state.host.captureShadowFrame();
  if (!sourceFrame) {
    if (!state.raylibShadowNoSourceLogged) {
      const status = state.host.getStatus();
      overlayLog.debug("Raylib shadow frame unavailable: frameCount={frameCount} {info}", {
        frameCount: status.frameCount,
        info: status.lastLayerInfo ?? "no layer info",
      });
      state.raylibShadowNoSourceLogged = true;
    }
    return false;
  }
  const sceneContext = state.host.getRaythreeSceneContext();
  if (!sceneContext) {
    if (!state.raylibShadowNoSceneLogged) {
      const status = state.host.getStatus();
      overlayLog.debug("Raythree scene context unavailable: frameCount={frameCount} {info}", {
        frameCount: status.frameCount,
        info: status.lastLayerInfo ?? "no layer info",
      });
      state.raylibShadowNoSceneLogged = true;
    }
    return false;
  }
  state.raylibHostPrepMetric.record(performance.now() - prepStartedAt);

  if (state.uploadedFrames === 1) {
    logFirstOverlayUpload(
      buildRaylibModeLabel(),
      sourceFrame.eyeWidth,
      sourceFrame.eyeHeight,
      sourceFrame.outputWidth,
      sourceFrame.outputHeight,
    );
  }

  const extractStartedAt = performance.now();
  const raythreeProbes = {
    sceneMatrix: state.raythreeSceneMatrixMetric,
    leftEye: state.raythreeLeftEyeMetric,
    rightEye: state.raythreeRightEyeMetric,
    ui: state.raythreeUiMetric,
  };
  const payload = state.raythreeSceneBridge.buildPayload(
    sceneContext,
    sourceFrame,
    undefined,
    raythreeProbes,
  );
  state.raythreeExtractMetric.record(performance.now() - extractStartedAt);

  if (renderScaleDirty) return applyRenderScaleChange();
  const handlerT0 = performance.now();
  const projection = state.raylibProjectionOverlayEnabled;
  const pipelined = projection && state.raylibPresentPipelined;
  if (!pipelined) state.raylibPendingProjectionFrame = null;
  if (projection) {
    if (state.nativeRaylibPacer) {
      state.nativeRaylibPacer.extraPredictionFrames = state.raylibPresentDisplayFrames - 1 +
        (pipelined ? 1 : 0);
    }
    if (state.compositorTimingProbe) {
      const timing = state.nativeRaylibPacer?.readCompositorFrameTiming(1);
      if (timing && state.compositorTimings.at(-1)?.frameIndex !== timing.frameIndex) {
        state.compositorTimings.push(timing);
        if (state.compositorTimings.length > 600) state.compositorTimings.shift();
      }
    }
  }
  if (pipelined) {
    // Present the frame rendered last iteration in this frame's window, then render this one.
    // Only the sim above has to beat the window; rendering gets the rest of the frame.
    const pending = state.raylibPendingProjectionFrame;
    state.raylibPendingProjectionFrame = null;
    if (pending && await awaitProjectionPresentWindow(vsyncFrameIndex, frameStartedMs)) {
      if (!presentRaylibProjectionOverlays(pending.frame, pending.textures)) {
        return recoverRaylibOverlayTargets("projection overlay present rejected a texture");
      }
      state.raylibShownProjectionTexture = pending.textures.left;
    }
    if (!state.raylibOverlayRaylib.useEyeTargetsOtherThan([state.raylibShownProjectionTexture])) {
      return recoverRaylibOverlayTargets("no free projection eye targets");
    }
  }
  tickHeadsetDepth();
  const rt = state.raylibOverlayRaylib.renderRaythreeFrame(payload, { skipCombine: projection });
  const renderMs = rt.totalMs;
  // Ship the same IR the in-worker overlay just rasterized to every registered
  // view; independent process, independent render rate, no second scene.
  publishRaythreeFrameToViews(payload, getSceneBackgroundColor(sceneContext.scene));

  const openvrT0 = performance.now();
  if (!state.raylibOverlayRaylib.isOutputTextureValid()) {
    // Rebuild rather than latch the overlay off for the rest of the session; a
    // toggle around the OpenVR texture import can invalidate the FBO transiently.
    return recoverRaylibOverlayTargets("invalid Raylib output texture");
  }
  if (pipelined) {
    const textures = state.raylibOverlayRaylib.getEyeTextureHandles();
    if (textures) {
      const frame = payload.frame;
      state.raylibPendingProjectionFrame = {
        textures,
        frame: {
          leftEyeViewMatrix: new Float32Array(frame.leftEyeViewMatrix),
          leftEyeProjectionMatrix: new Float32Array(frame.leftEyeProjectionMatrix),
          rightEyeViewMatrix: new Float32Array(frame.rightEyeViewMatrix),
          rightEyeProjectionMatrix: new Float32Array(frame.rightEyeProjectionMatrix),
        },
      };
    }
  } else if (projection) {
    // A missed frame is not presented; its targets are free to draw the next one into.
    if (await awaitProjectionPresentWindow(vsyncFrameIndex, frameStartedMs)) {
      const textures = state.raylibOverlayRaylib.getEyeTextureHandles();
      if (!textures || !presentRaylibProjectionOverlays(payload.frame, textures)) {
        return recoverRaylibOverlayTargets("projection overlay present rejected a texture");
      }
      state.raylibShownProjectionTexture = textures.left;
      state.raylibOverlayRaylib.useEyeTargetsOtherThan([textures.left]);
    }
  } else {
    dropRaylibProjectionOverlays();
    ensureRaylibOverlayForFrame();
    if (!state.raylibOverlay) {
      throw new Error("OpenVR Raylib overlay not initialized");
    }
    state.raylibOverlay.setTextureHandle(
      state.raylibOverlayRaylib.getTextureHandle(),
    );
    if (!state.raylibOverlay.present()) {
      return recoverRaylibOverlayTargets("Raylib overlay present rejected the texture");
    }
  }
  raylibOverlayRecoveryAttempts = 0;
  state.frameStability.record(
    state.nativeRaylibPacer?.getLastPaceResult() ?? null,
    sourceFrame.frameCount,
    1000 / (state.nominalHmdDisplayHz ?? 90),
  );
  const openvrMs = performance.now() - openvrT0;
  const handlerMs = performance.now() - handlerT0;

  recordRaylibOverlayMetrics({
    handlerMs,
    renderMs,
    openvrMs,
    renderLeftMs: rt.leftMs,
    renderRightMs: rt.rightMs,
    renderLeftSyncMs: rt.renderLeftSyncMs,
    renderLeftPrepMs: rt.renderLeftPrepMs,
    renderLeftOpaqueMs: rt.renderLeftOpaqueMs,
    renderLeftXparentMs: rt.renderLeftXparentMs,
    renderLeftUiMs: rt.renderLeftUiMs,
    renderLeftUiSortPrepMs: rt.renderLeftUiSortPrepMs,
    renderLeftUiPanelsMs: rt.renderLeftUiPanelsMs,
    renderLeftUiTextMs: rt.renderLeftUiTextMs,
    renderLeftEndMs: rt.renderLeftEndMs,
    renderRightSyncMs: rt.renderRightSyncMs,
    renderRightPrepMs: rt.renderRightPrepMs,
    renderRightOpaqueMs: rt.renderRightOpaqueMs,
    renderRightXparentMs: rt.renderRightXparentMs,
    renderRightUiMs: rt.renderRightUiMs,
    renderRightUiSortPrepMs: rt.renderRightUiSortPrepMs,
    renderRightUiPanelsMs: rt.renderRightUiPanelsMs,
    renderRightUiTextMs: rt.renderRightUiTextMs,
    renderRightEndMs: rt.renderRightEndMs,
    renderCombineMs: rt.combineMs,
    renderSyncMs: rt.renderSyncMs,
    renderDrawMs: rt.renderDrawMs,
    batchGeometries: rt.batchGeometries,
    batchMaterials: rt.batchMaterials,
    uiPanelCount: rt.uiPanelCount,
    uiTextCount: rt.uiTextCount,
    uiPanelDrawn: rt.uiPanelDrawn,
    uiTextDrawn: rt.uiTextDrawn,
  });
  return true;
}

function openVrLookRotationFromWorldHmd(
  worldFromHmd: Float32Array,
): Float32Array {
  const hmdFromWorld = new THREE.Matrix4()
    .fromArray(worldFromHmd as unknown as number[])
    .invert();
  return new Float32Array(
    hmdFromWorld.multiply(new THREE.Matrix4().makeScale(1, 1, -1)).elements,
  );
}

function projectionHalfFov(matrix: Float32Array): number {
  const m5 = Number(matrix[5] ?? 0);
  return Number.isFinite(m5) && m5 !== 0 ? Math.atan(1 / m5) : ((112 / 2) * (Math.PI / 180));
}

function nativeDebugProjectionMatrix(): Float32Array {
  const camera = new THREE.PerspectiveCamera(112, 1, 0.05, 100);
  camera.updateProjectionMatrix();
  return new Float32Array(camera.projectionMatrix.elements);
}

function buildNativeOpenVrDebugFrame(): NativeOpenVrRaylibDebugFrame | null {
  const pacer = state.nativeRaylibPacer;
  const vr = state.nativeRaylibVrSystem;
  if (!pacer || !vr) {
    return null;
  }

  const trace = state.nativeRaylibDebugTraceFirstFrame;
  if (trace) overlayLog.debug("native debug frame: pace");
  pacer.paceToDisplayAndRefreshPoses();
  pacer.maybeLogFps();
  if (trace) overlayLog.debug("native debug frame: read hmd");
  const hmd = pacer.getCachedHmdEmulation();
  if (!hmd) {
    return null;
  }

  if (trace) {
    overlayLog.debug("native debug frame: controller index");
  }
  const leftControllerSelection = getNativeRaylibControllerSelection(
    OpenVR.TrackedControllerRole.TrackedControllerRole_LeftHand,
  );
  const leftControllerIndex = leftControllerSelection.index;
  if (trace) {
    overlayLog.debug("native debug frame: controller index={index}", {
      index: leftControllerIndex,
    });
  }
  const leftController = leftControllerSelection.pose;
  const worldFromHmd = new THREE.Matrix4().fromArray(
    hmd.matrix as unknown as number[],
  );
  if (trace) {
    overlayLog.debug("native debug frame: eye matrices");
  }
  const ipdMeters = 0.064;
  const leftWorld = new THREE.Matrix4()
    .copy(worldFromHmd)
    .multiply(new THREE.Matrix4().makeTranslation(-ipdMeters * 0.5, 0, 0));
  const rightWorld = new THREE.Matrix4()
    .copy(worldFromHmd)
    .multiply(new THREE.Matrix4().makeTranslation(ipdMeters * 0.5, 0, 0));
  if (trace) {
    overlayLog.debug("native debug frame: synthetic projection");
  }
  const leftProjection = nativeDebugProjectionMatrix();
  const rightProjection = nativeDebugProjectionMatrix();

  return {
    leftProjectionMatrix: leftProjection,
    leftViewMatrix: new Float32Array(leftWorld.invert().elements),
    rightProjectionMatrix: rightProjection,
    rightViewMatrix: new Float32Array(rightWorld.invert().elements),
    lookRotation: openVrLookRotationFromWorldHmd(hmd.matrix),
    halfFovInRadians: projectionHalfFov(leftProjection),
    hmdPosition: new Float32Array(hmd.position),
    leftControllerPosition: leftController ? new Float32Array(leftController.position) : null,
  };
}

function getNativeRaylibLeftControllerPosition(): Float32Array | null {
  const pose = getNativeRaylibControllerPose(
    OpenVR.TrackedControllerRole.TrackedControllerRole_LeftHand,
  );
  return pose ? new Float32Array(pose.position) : null;
}

function getNativeRaylibControllerPose(
  role: OpenVR.TrackedControllerRole,
): OpenVrHmdEmulationPose | null {
  return getNativeRaylibControllerSelection(role).pose;
}

function getNativeRaylibControllerSelection(
  role: OpenVR.TrackedControllerRole,
): {
  index: number;
  pose: OpenVrHmdEmulationPose | null;
  rawPose: OpenVrHmdEmulationPose | null;
  controllerType: string | null;
} {
  const pacer = state.nativeRaylibPacer;
  const vr = state.nativeRaylibVrSystem;
  if (!pacer || !vr) {
    return {
      index: OpenVR.k_unTrackedDeviceIndexInvalid,
      pose: null,
      rawPose: null,
      controllerType: null,
    };
  }

  const isLeft = role === OpenVR.TrackedControllerRole.TrackedControllerRole_LeftHand;
  const cachedIndex = isLeft
    ? state.nativeRaylibLeftControllerIndex
    : state.nativeRaylibRightControllerIndex;
  const roleIndex = vr.GetTrackedDeviceIndexForControllerRole(role);
  const index = selectActiveControllerIndex({
    cachedIndex,
    roleIndex,
    invalidIndex: OpenVR.k_unTrackedDeviceIndexInvalid,
    maxDeviceCount: OpenVR.k_unMaxTrackedDeviceCount,
    isActiveControllerForRole: (candidate) =>
      pacer.getCachedTrackedDevicePose(candidate) != null &&
      vr.IsTrackedDeviceConnected(candidate) &&
      vr.GetTrackedDeviceClass(candidate) ===
        OpenVR.TrackedDeviceClass.TrackedDeviceClass_Controller &&
      vr.GetControllerRoleForTrackedDeviceIndex(candidate) === role,
  });
  if (isLeft) {
    state.nativeRaylibLeftControllerIndex = index;
  } else {
    state.nativeRaylibRightControllerIndex = index;
  }
  if (index !== cachedIndex && index !== OpenVR.k_unTrackedDeviceIndexInvalid) {
    const hand = isLeft ? "left" : "right";
    const props = {
      hand,
      index,
      ...(cachedIndex != null && cachedIndex !== OpenVR.k_unTrackedDeviceIndexInvalid
        ? { replacedIndex: cachedIndex }
        : {}),
    };
    if (lastLoggedControllerIndex[hand] !== index) {
      lastLoggedControllerIndex[hand] = index;
      log.info("selected active {hand} controller index={index}", props);
    } else {
      log.debug("re-selected active {hand} controller index={index}", props);
    }
  }
  const trackedPose = index === OpenVR.k_unTrackedDeviceIndexInvalid
    ? null
    : pacer.getCachedTrackedDevicePose(index);
  const tip = state.controllerTipPoseResolver;
  const pose = trackedPose && tip ? tip.resolve(index, trackedPose) : trackedPose;
  const controllerType = trackedPose && tip ? tip.lastControllerType(index) : null;
  // Laser offsets are saved per controller model.
  if (trackedPose && tip) {
    setLaserControllerModel(isLeft ? "left" : "right", tip.lastRenderModel(index));
  }
  return { index, pose, rawPose: trackedPose, controllerType };
}

async function uploadNativeRaylibDebugFrame() {
  if (!state.raylibOverlayRaylib) {
    return false;
  }
  const trace = state.nativeRaylibDebugTraceFirstFrame;
  if (trace) overlayLog.debug("native debug frame: build");
  const frame = buildNativeOpenVrDebugFrame();
  if (!frame) {
    return false;
  }
  if (trace) {
    overlayLog.debug("native debug frame: raylib render");
  }
  const t0 = performance.now();
  const rt = state.raylibOverlayRaylib.renderNativeOpenVrDebugFrame(frame);
  state.raylibOvrRenderMetric.record(rt.totalMs);
  state.raylibOvrEyeLeftMetric.record(rt.leftMs);
  state.raylibOvrEyeRightMetric.record(rt.rightMs);
  state.raylibOvrCombineMetric.record(rt.combineMs);
  const openvrT0 = performance.now();
  if (trace) {
    overlayLog.debug("native debug frame: openvr overlay ensure");
  }
  ensureRaylibOverlayForFrame();
  if (!state.raylibOverlay) {
    throw new Error("OpenVR Raylib overlay not initialized");
  }
  if (trace) {
    overlayLog.debug("native debug frame: openvr overlay present");
  }
  if (!state.raylibOverlayRaylib.isOutputTextureValid()) {
    state.overlayRunning = false;
    overlayLog.error("refusing to submit an invalid Raylib output texture");
    return false;
  }
  state.raylibOverlay.setTextureHandle(
    state.raylibOverlayRaylib.getTextureHandle(),
  );
  if (!state.raylibOverlay.present()) {
    return recoverRaylibOverlayTargets("Raylib overlay present rejected the texture");
  }
  state.raylibOvrOpenvrMetric.record(performance.now() - openvrT0);
  state.raylibOvrHandlerMetric.record(performance.now() - t0);
  if (trace) {
    state.nativeRaylibDebugTraceFirstFrame = false;
    overlayLog.debug("native debug frame: first frame complete");
  }
  return true;
}

async function pumpOverlayFrames() {
  const dropCrash = getCrashOnDroppedFrameMode();
  while (state.overlayRunning) {
    if (
      !state.raylibOverlayRaylib && !state.webGpuOverlayGl &&
      !state.nativeRaylibDebug
    ) {
      // No OpenVR overlay (`--novr`, or detached): views are the only consumers.
      try {
        publishViewOnlyFrame();
      } catch (error) {
        overlayLog.error("view-only frame failed: {error}", { error });
      }
      await wait(4);
      continue;
    }
    if (state.nativeRaylibDebug) {
      try {
        const frameStartedAt = performance.now();
        if (await uploadNativeRaylibDebugFrame()) {
          state.uploadedFrames++;
          state.overlayFpsCounter.mark();
          state.frameMetric.record(performance.now() - frameStartedAt);
          maybeLogOverlayPerf();
        } else {
          await wait(1);
        }
      } catch (error) {
        overlayLog.error("native Raylib debug frame failed: {error}", { error });
        state.overlayRunning = false;
        throw error;
      }
      continue;
    }
    if (state.raylibBypassRaythree) {
      try {
        if (!state.raylibBypassRaythreeLogged) {
          overlayLog.info(
            "raylib overlay bypassing WebXR frame gate and Raythree (native OpenVR debug frame)",
          );
          state.raylibBypassRaythreeLogged = true;
        }
        const frameStartedAt = performance.now();
        if (await uploadNativeRaylibDebugFrame()) {
          state.uploadedFrames++;
          state.overlayFpsCounter.mark();
          state.frameMetric.record(performance.now() - frameStartedAt);
          maybeLogOverlayPerf();
        } else {
          await wait(1);
        }
      } catch (error) {
        overlayLog.error("raylib bypass frame failed: {error}", { error });
        state.overlayRunning = false;
        throw error;
      }
      continue;
    }
    if (state.raylibOpenVrPacedRaythree) {
      try {
        if (!state.raylibOpenVrPacedRaythreeLogged) {
          overlayLog.info(
            "raylib overlay OpenVR-paced Raythree mode (latest host scene, no WebXR frame gate)",
          );
          state.raylibOpenVrPacedRaythreeLogged = true;
        }
        if (raylibMaxFps > 0 && state.raylibLastRenderedAt > 0) {
          const remainingMs = 1000 / raylibMaxFps -
            (performance.now() - state.raylibLastRenderedAt);
          if (remainingMs > 0.5) {
            await wait(remainingMs);
          }
        }
        const frameStartedAt = performance.now();
        let rendered = await uploadRaylibShadowFrame();
        if (!rendered && state.overlayRunning) {
          rendered = await uploadNativeRaylibDebugFrame();
        }
        if (rendered) {
          state.raylibLastRenderedAt = frameStartedAt;
          state.uploadedFrames++;
          state.overlayFpsCounter.mark();
          state.frameMetric.record(performance.now() - frameStartedAt);
          maybeLogOverlayPerf();
          overlayFrameFailureBackoffMs = OVERLAY_FRAME_FAILURE_BACKOFF_MS;
          await wait(0);
        } else {
          await wait(1);
        }
      } catch (error) {
        await handleOverlayFrameFailure(error, "OpenVR-paced Raythree frame");
      }
      continue;
    }
    if (!state.host || !hasAnyOverlayMode()) {
      await wait(10);
      continue;
    }

    const hostFrameCount = state.host.getFrameCount();
    if (
      dropCrash.overlay &&
      hostFrameCount > WEBXR_CRASH_ON_DROP_WARMUP_FRAMES &&
      state.lastUploadedHostFrameCount >= 0
    ) {
      if (hostFrameCount > state.lastUploadedHostFrameCount + 1) {
        throw new Error(
          `[webxr] overlay path missed host frame(s): lastUploadAtHostFrame=${state.lastUploadedHostFrameCount} now=${hostFrameCount} (one host tick advanced without a matching overlay run)`,
        );
      }
    }
    if (hostFrameCount <= state.lastUploadedHostFrameCount) {
      await wait(1);
      continue;
    }

    const canUseRaylib = includesRaylibOverlay(state.overlayRenderMode) &&
      Boolean(state.raylibOverlayRaylib);
    const canUseWebGpu = includesWebGpuOverlay(state.overlayRenderMode) &&
      Boolean(state.webGpuOverlayGl);
    if (!canUseRaylib && !canUseWebGpu) {
      await wait(10);
      continue;
    }

    if (hostFrameCount <= 0) {
      state.waitLogCounter++;
      if (state.waitLogCounter % 120 === 0) {
        const status = state.host.getStatus();
        overlayLog.debug("waiting for frameCount={frameCount}: {info}", {
          frameCount: status.frameCount,
          info: status.lastLayerInfo ?? "no layer info",
        });
      }
      await wait(1);
      continue;
    }

    try {
      state.waitLogCounter = 0;
      const frameStartedAt = performance.now();
      state.uploadedFrames++;
      state.lastUploadedHostFrameCount = hostFrameCount;
      state.overlayFpsCounter.mark();
      const now = performance.now();
      if (state.frameLogsEnabled && now - state.lastOverlayFpsLogAt >= 1000) {
        state.lastOverlayFpsLogAt = now;
        const nom = state.nominalHmdDisplayHz;
        const tail = nom != null && Number.isFinite(nom)
          ? ` (OpenVR ${nom.toFixed(0)} Hz nominal)`
          : "";
        perfLog.info("overlay={fps}{tail}", {
          fps: Number(state.overlayFpsCounter.getFps().toFixed(1)),
          tail,
        });
      }
      let renderedAny = false;
      if (canUseWebGpu) {
        renderedAny = await uploadWebGpuSceneFrame() || renderedAny;
      }
      if (canUseRaylib) {
        renderedAny = await uploadRaylibShadowFrame() || renderedAny;
      }
      if (!renderedAny) {
        state.uploadedFrames--;
        await wait(1);
        continue;
      }
      state.frameMetric.record(performance.now() - frameStartedAt);

      maybeLogOverlayPerf();
    } catch (error) {
      overlayLog.error("overlay frame upload failed: {error}", { error });
      state.overlayRunning = false;
      throw error;
    }
  }
}

function fmtPerfInterval(
  label: string,
  sample: IntervalMetricSample | null,
): string | null {
  if (!sample) {
    return null;
  }
  return `${label}=${sample.avgMs.toFixed(2)}ms avg ${sample.maxMs.toFixed(2)}ms max`;
}

/** Same as {@link fmtPerfInterval} but for non-ms counters recorded via `IntervalMetric`. */
function fmtPerfCount(
  label: string,
  sample: IntervalMetricSample | null,
): string | null {
  if (!sample) {
    return null;
  }
  return `${label}=${sample.avgMs.toFixed(1)} avg ${sample.maxMs.toFixed(0)} max`;
}

const lowFpsWatch = new LowFpsWatch();
let sceneFpsSampledAt = 0;

/**
 * Tells the user when PetPlay's own scene falls behind the headset. This worker's frame rate, not
 * the renderer's: SteamVR slows that one down with the game.
 */
function watchSceneFps(): void {
  const now = performance.now();
  const nominal = state.nominalHmdDisplayHz;
  if (nominal == null || state.host == null || now - sceneFpsSampledAt < 1000) return;
  sceneFpsSampledAt = now;
  const fps = Math.round(state.host.getStatus().xrFps);
  const news = lowFpsWatch.sample(fps, nominal, now);
  if (news == null) return;
  logNotice(
    ["webxr", "perf"],
    news === "low" ? "Low performance: {fps} of {nominal} fps" : "Performance is back: {fps} fps",
    { fps, nominal: Math.round(nominal) },
    news === "low"
      ? { id: "low-fps", kind: "error", icon: "🐌" }
      : { id: "low-fps", icon: "🚀" },
  );
}

function maybeLogOverlayPerf() {
  if (!state.frameLogsEnabled) {
    return;
  }
  const now = performance.now();
  if (now - state.lastPerfLogAt < 1000) {
    return;
  }

  state.lastPerfLogAt = now;
  const uploadSample = state.uploadMetric.flush();
  const presentSample = state.presentMetric.flush();
  const frameSample = state.frameMetric.flush();
  const raythreeSample = state.raythreeExtractMetric.flush();
  const sceneMx = state.raythreeSceneMatrixMetric.flush();
  const rayL = state.raythreeLeftEyeMetric.flush();
  const rayR = state.raythreeRightEyeMetric.flush();
  const rayUi = state.raythreeUiMetric.flush();
  const hostPrep = state.raylibHostPrepMetric.flush();
  const ovrH = state.raylibOvrHandlerMetric.flush();
  const ovrR = state.raylibOvrRenderMetric.flush();
  const ovrO = state.raylibOvrOpenvrMetric.flush();
  const ovrEL = state.raylibOvrEyeLeftMetric.flush();
  const ovrER = state.raylibOvrEyeRightMetric.flush();
  const ovrLSy = state.raylibOvrEyeLSyncMetric.flush();
  const ovrLPr = state.raylibOvrEyeLPrepMetric.flush();
  const ovrLOp = state.raylibOvrEyeLOpaqueMetric.flush();
  const ovrLXp = state.raylibOvrEyeLXparentMetric.flush();
  const ovrLUi = state.raylibOvrEyeLUiMetric.flush();
  const ovrLUiS = state.raylibOvrEyeLUiSortMetric.flush();
  const ovrLUiP = state.raylibOvrEyeLUiPanMetric.flush();
  const ovrLUiT = state.raylibOvrEyeLUiTxtMetric.flush();
  const ovrLEd = state.raylibOvrEyeLEndMetric.flush();
  const ovrRSy = state.raylibOvrEyeRSyncMetric.flush();
  const ovrRPr = state.raylibOvrEyeRPrepMetric.flush();
  const ovrROp = state.raylibOvrEyeROpaqueMetric.flush();
  const ovrRXp = state.raylibOvrEyeRXparentMetric.flush();
  const ovrRUi = state.raylibOvrEyeRUiMetric.flush();
  const ovrRUiS = state.raylibOvrEyeRUiSortMetric.flush();
  const ovrRUiP = state.raylibOvrEyeRUiPanMetric.flush();
  const ovrRUiT = state.raylibOvrEyeRUiTxtMetric.flush();
  const ovrREd = state.raylibOvrEyeREndMetric.flush();
  const ovrCb = state.raylibOvrCombineMetric.flush();
  const ovrSync = state.raylibOvrSyncMetric.flush();
  const ovrDr = state.raylibOvrDrawMetric.flush();
  const ovrBG = state.raylibOvrBatchGeoMetric.flush();
  const ovrBM = state.raylibOvrBatchMatMetric.flush();
  const ovrUIPC = state.raylibOvrUiPanelCountMetric.flush();
  const ovrUITC = state.raylibOvrUiTextCountMetric.flush();
  const ovrUIPD = state.raylibOvrUiPanelDrawnMetric.flush();
  const ovrUITD = state.raylibOvrUiTextDrawnMetric.flush();

  // Combine left/right eye metrics
  const combineSamples = (
    left: IntervalMetricSample | null,
    right: IntervalMetricSample | null,
  ): IntervalMetricSample | null => {
    if (!left && !right) return null;
    if (!left) return right;
    if (!right) return left;
    return {
      avgMs: (left.avgMs + right.avgMs) / 2,
      maxMs: Math.max(left.maxMs, right.maxMs),
      count: left.count + right.count,
    };
  };

  const ovrEye = combineSamples(ovrEL, ovrER);
  const ovrEyeSy = combineSamples(ovrLSy, ovrRSy);
  const ovrPr = combineSamples(ovrLPr, ovrRPr);
  const ovrOp = combineSamples(ovrLOp, ovrROp);
  const ovrXp = combineSamples(ovrLXp, ovrRXp);
  const ovrUi = combineSamples(ovrLUi, ovrRUi);
  const ovrUiS = combineSamples(ovrLUiS, ovrRUiS);
  const ovrUiP = combineSamples(ovrLUiP, ovrRUiP);
  const ovrUiT = combineSamples(ovrLUiT, ovrRUiT);
  const ovrEd = combineSamples(ovrLEd, ovrREd);
  if (
    !uploadSample && !presentSample && !frameSample && !raythreeSample &&
    !sceneMx && !rayL && !rayR && !rayUi && !hostPrep &&
    !ovrH && !ovrR && !ovrO && !ovrEye && !ovrEyeSy && !ovrPr && !ovrOp &&
    !ovrXp &&
    !ovrUi && !ovrUiS && !ovrUiP && !ovrUiT && !ovrEd &&
    !ovrCb && !ovrSync && !ovrDr && !ovrBG && !ovrBM && !ovrUIPC && !ovrUITC &&
    !ovrUIPD && !ovrUITD
  ) {
    return;
  }

  const parts: string[] = [];
  for (
    const line of [
      fmtPerfInterval("host-prep", hostPrep),
      fmtPerfInterval("raythree-total", raythreeSample),
      fmtPerfInterval("rt-sceneMx", sceneMx),
      fmtPerfInterval("rt-left", rayL),
      fmtPerfInterval("rt-right", rayR),
      fmtPerfInterval("rt-ui", rayUi),
      fmtPerfInterval("rl-ovr-handler", ovrH),
      fmtPerfInterval("rl-ovr-render", ovrR),
      fmtPerfInterval("rl-ovr-eye", ovrEye),
      fmtPerfInterval("rl-ovr-sy", ovrEyeSy),
      fmtPerfInterval("rl-ovr-pr", ovrPr),
      fmtPerfInterval("rl-ovr-opq", ovrOp),
      fmtPerfInterval("rl-ovr-xp", ovrXp),
      fmtPerfInterval("rl-ovr-ui", ovrUi),
      fmtPerfInterval("rl-ovr-uiS", ovrUiS),
      fmtPerfInterval("rl-ovr-uiP", ovrUiP),
      fmtPerfInterval("rl-ovr-uiT", ovrUiT),
      fmtPerfInterval("rl-ovr-end", ovrEd),
      fmtPerfInterval("rl-ovr-sync", ovrSync),
      fmtPerfInterval("rl-ovr-draw", ovrDr),
      fmtPerfCount("rl-ovr-geoBatch", ovrBG),
      fmtPerfCount("rl-ovr-matBatch", ovrBM),
      fmtPerfCount("rl-ovr-ui#pan", ovrUIPC),
      fmtPerfCount("rl-ovr-ui#txt", ovrUITC),
      fmtPerfCount("rl-ovr-ui#panDr", ovrUIPD),
      fmtPerfCount("rl-ovr-ui#txtDr", ovrUITD),
      fmtPerfInterval("rl-ovr-combine", ovrCb),
      fmtPerfInterval("rl-ovr-settex", ovrO),
      fmtPerfInterval("upload", uploadSample),
      fmtPerfInterval("present", presentSample),
      fmtPerfInterval("frame", frameSample),
    ]
  ) {
    if (line) {
      parts.push(line);
    }
  }
  perfLog.info("{summary}", { summary: parts.join(" | ") });
  const stability = state.frameStability.flush();
  if (stability.frames > 0) {
    perfLog.info("stability {stability}", { stability: formatFrameStability(stability) });
  }
}

const IDENTITY_DEVICE_POSE = {
  matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
  position: [0, 0, 0] as [number, number, number],
  quaternion: [0, 0, 0, 1] as [number, number, number, number],
};

/**
 * The same device-to-pose offsets the decoupled renderer uses for its `*-ray` and `*-hand`
 * anchors: the render model tip, and for the grip the scene's ray-to-grip offset on top.
 */
function resolveControllerDeviceFrame(space: string) {
  const [hand, kind] = space.split("-");
  const system = state.nativeRaylibVrSystem;
  const tip = state.controllerTipPoseResolver;
  if ((hand !== "left" && hand !== "right") || (kind !== "ray" && kind !== "hand")) return null;
  if (!system || !tip) return null;
  const deviceIndex = system.GetTrackedDeviceIndexForControllerRole(
    hand === "left"
      ? OpenVR.TrackedControllerRole.TrackedControllerRole_LeftHand
      : OpenVR.TrackedControllerRole.TrackedControllerRole_RightHand,
  );
  if (deviceIndex === OpenVR.k_unTrackedDeviceIndexInvalid) return null;
  const deviceToPose = new THREE.Matrix4().fromArray(
    tip.resolve(deviceIndex, IDENTITY_DEVICE_POSE).matrix,
  );
  if (kind === "hand") {
    const grip = state.host?.getRaythreeSceneContext()?.renderGripOffsets?.[hand];
    if (!grip) return null;
    deviceToPose.multiply(new THREE.Matrix4().fromArray(grip));
  }
  return { deviceIndex, deviceToPose: deviceToPose.elements };
}
