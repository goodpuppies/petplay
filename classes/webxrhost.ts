import { updateCompositorInputCamera } from "./compositorInputCamera.ts";
import { SteamVrRemoteControls } from "./environment/steamVrRemoteControls.tsx";
import React from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import "./browserStoragePolyfill.ts";
import { requestProcessCrash } from "./processExitRequest.ts";
import { advance, createRoot } from "@react-three/fiber/webgpu";
import { currentXRFrame } from "./xrFrameBridge.ts";
import { createXRStore, XR, XROrigin } from "@react-three/xr";
import { LogChannel } from "@mommysgoodpuppy/logchannel";
import { P } from "../submodules/OpenVR_TS_Bindings_Deno/pointers.ts";
import { createStruct } from "../submodules/OpenVR_TS_Bindings_Deno/utils.ts";
import {
  assert,
  inspectTextureForNonBlackPixels,
  type MappedTextureReadback,
  type NonBlackPixelReport,
  type OverlayUploadFormat,
  type StereoMappedTextureReadback,
  StereoTextureReadbackRing,
  TextureReadbackRing,
} from "./webgpu.ts";
import { NativeControllerHud } from "./environment/nativeFrontend.tsx";
import { NativeHandHud } from "./environment/petplayXrHand.tsx";
import { getExternalRayFocus } from "./environment/externalRayFocus.ts";
import { WebXRScene } from "./environment/scene.tsx";
import { FpsCounter } from "./fpsCounter.ts";
import { FrameDropRecorder, type FrameDropSummary } from "./frameDropRecorder.ts";
import { IntervalMetric } from "./intervalMetric.ts";
import { getWindowLayerVisible } from "./environment/windowLayerMode.ts";
import { getToolEditMode } from "./environment/toolEditMode.ts";
import { isSettingsWindowOpen } from "./environment/settingsWindowStore.ts";
import { setHandButtons, takenHandButtons } from "./environment/handButtons.ts";
import { isHandGrabbing } from "./environment/oneHandScale.ts";
import { getActiveSpringCount } from "./environment/ui/motion.ts";
import { tempFile } from "./utils.ts";
import {
  installWebXRHostPolyfills,
  runManualAnimationFrame,
  type WebXrHostPolyfillOptions,
} from "./webxrPolyfills.ts";
import {
  type OpenVrHmdEmulationPose,
  type OpenVrOverlayFramePacer,
  type OpenVrOverlayPaceMode,
  tryCreateOpenVrOverlayFramePacer,
} from "./openVrOverlayFramePacing.ts";
import {
  type DirectOpenVrControllerPose,
  type DirectOpenVrInputSnapshot,
  DirectOpenVrInputSource,
} from "./directOpenVrInputSource.ts";
import { WEBXR_CRASH_ON_DROP_WARMUP_FRAMES } from "./webxrCrashOnDrop.ts";
import { describeProjectionLayer, getProjectionLayer } from "./webxrProjectionLayer.ts";
import { WebXRSurfaceHost } from "./webxrSurfaceHost.ts";
import { playspaceFrame } from "./playspaceFrame.ts";
import { PlayspaceMover } from "./playspaceMover.ts";
import { syncInputFocusOverlays } from "./inputFocusOverlays.ts";
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import {
  getScheduler,
  useFrame as useR3FFrame,
} from "npm:@react-three/fiber@10.0.0-alpha.6/webgpu";
// @ts-ignore no types for vendored JS build output
import * as iwerModule from "../submodules/threewebxrwebgpudeno/submodules/iwer/packages/iwer/build/iwer.module.js";

// External pacer pulses are coalesced by sequence number, not queued. Under VR
// load the IWER rAF that consumes the latest pulse can legitimately arrive more
// than 25 ms later; discarding it caused multi-hundred-ms R3F/input stalls.

type OpenVrPoseActionData = ReturnType<typeof OpenVR.InputPoseActionDataStruct.read>;
type OpenVrDigitalActionData = ReturnType<typeof OpenVR.InputDigitalActionDataStruct.read>;
export type ExternalControllerData = [
  OpenVrPoseActionData,
  OpenVrPoseActionData,
  OpenVrDigitalActionData,
  OpenVrDigitalActionData,
  OpenVrDigitalActionData,
  OpenVrDigitalActionData,
];

type StartOptions = {
  width?: number;
  height?: number;
  title?: string;
  debugWindow?: boolean;
  vrSystemPointer?: number | bigint | null;
  sessionMode?: "immersive-vr" | "immersive-ar";
  alpha?: boolean;
  wristMenuActor?: string | null;
  /** PetPlay display-overlay host actor id — syncs scene displays with presentation overlays. */
  displayOverlayHostActor?: string | null;
  /** The desktopInput actor the scene's displays and keyboard inject through. */
  desktopInputActor?: string | null;
  /** VRChat instance peer discovery + TOFU actor (`petplay/peers.ts`). */
  peersActor?: string | null;
  /**
   * When the OpenVR ghost uses only the Raylib path (`overlayRenderMode: "raylib"`), the WebGPU
   * projection layer does not need a full scene draw — Raythree reads the Three graph and
   * Raylib composites elsewhere. This skips `WebGPURenderer` GPU submission while still running
   * the XR camera rig (same as the start of a normal `render` call) so `useFrame` + matrices
   * stay in sync. Set `overlayRenderMode` to `both` or `webgpu` (or `debugWindow: true`) when you
   * need a real WebGPU XR framebuffer for comparison.
   */
  skipWebGpuXrDraw?: boolean;
  /** `IVRSystem` HMD `Prop_DisplayFrequency_Float` (Hz) from the hmd actor — for FPS log context only. */
  nominalHmdDisplayHz?: number | null;
  /**
   * `IVRCompositor` (OpenVR). Used with `vrSystemPointer` for overlay-legal frame pacing
   * (`GetTimeSinceLastVsync` + `CanRenderScene`); omit to skip the compositor gate.
   */
  vrCompositorPointer?: number | bigint | null;
  /**
   * `IVRInput` (OpenVR). When provided, {@link DirectOpenVrInputSource} reads trigger / grab
   * buttons directly from the action manifest each frame.
   */
  vrInputPointer?: number | bigint | null;
  /** `IVRChaperoneSetup` (OpenVR). Enables space move ({@link PlayspaceMover}). */
  vrChaperoneSetupPointer?: number | bigint | null;
  /**
   * Each XR session rAF tick, right after `paceToDisplayAndRefreshPoses` (when
   * present) and before HMD/controller emulation. Use to ingest cross-actor
   * controller input (e.g. SharedArrayBuffer) for this display frame.
   * **Must be synchronous** — `XRFrame` is only valid for the synchronous rAF
   * invocation; `await` here invalidates the frame before `advance()` (WebXR / IWER).
   */
  onBeforeExternalControllerApply?: () => void;
  /**
   * When `true` (default), drive IWER’s global rAF with OpenVR display timing
   * (`openVrOverlayFramePacing`) instead of a fixed setTimeout. Set `false` to A/B test
   * the old synthetic rAF only.
   */
  useOpenVrOverlayFramePacing?: boolean;
  /** Explicitly disable the old renderer-driven simulation tick for independent consumers. */
  externalFramePacing?: boolean;
  /**
   * When true, WebXRHost does not independently sample OpenVR HMD poses. The external overlay loop
   * owns sampling and its shared DirectOpenVrInputSource snapshot still drives IWER/R3F tracking.
   */
  disableOpenVrHmdPose?: boolean;
  /**
   * OpenVR `paceToDisplay` mode. `vsync` (default) waits for a new display index per tick (~HMD Hz).
   * `fast` samples once with no vsync spin — higher simulation / R3F rate; may duplicate photons, more CPU.
   * Overrides `deno run ... --webxr-openvr-pace=...` when set.
   */
  openVrPace?: OpenVrOverlayPaceMode;
  /**
   * When the OpenVR overlay pacer is **not** used, set Deno’s synthetic `requestAnimationFrame` target
   * (Hz), e.g. 120, instead of `nominalHmdDisplayHz` or 16ms. Ignored when `openVrOverlayPacer` is active.
   * Overrides `deno run ... --webxr-polyfill-hz=...` when set.
   */
  webxrPolyfillHz?: number | null;
  /**
   * Minimum interval between manual XR rAF bodies (pose + `advance`). Offloads sim-vs-photon beat
   * when `openVrPace: fast` runs the loop far above the HMD/overlay (e.g. 200 sim Hz vs 75 display).
   * `undefined` = use `--webxr-sim-tick-hz=...` (default off). `"display"` = `1000 / nominalHmdDisplayHz` (or 90).
   * Overrides CLI when set.
   */
  simTickHz?: number | "display";
};

type WebXRStatus = {
  running: boolean;
  frameCount: number;
  xrFps: number;
  inspected: boolean;
  lastInspection: NonBlackPixelReport | null;
  error: string | null;
  lastLayerInfo: string | null;
  /** Largest wall gap between XR rAF callbacks (ms) since `start` (after first callback). */
  xrRafMaxIntervalMs: number;
  /** Count of rAF gaps > ~1.25× nominal frame time (after `WEBXR_CRASH_ON_DROP_WARMUP_FRAMES`). */
  xrRafSlowFrameCount: number;
  /** `OpenVrOverlayFramePacer` display index gaps (compositor may have missed vsyncs). */
  vsyncDisplayFramesSkipped: number;
  /** Always-on zero-alloc dropped-frame flight recorder summary. */
  flightRecorder: FrameDropSummary;
  desktopViewControlEnabled: boolean;
  desktopViewOffset: [number, number, number];
};

export type WebXRShadowFrame = {
  frameCount: number;
  eyeWidth: number;
  eyeHeight: number;
  outputWidth: number;
  outputHeight: number;
  lookRotation: Float32Array;
  viewerPosition: Float32Array;
  viewerQuaternion: Float32Array;
  leftEyePosition: Float32Array;
  leftEyeQuaternion: Float32Array;
  leftEyeViewMatrix: Float32Array;
  leftEyeProjectionMatrix: Float32Array;
  rightEyePosition: Float32Array;
  rightEyeQuaternion: Float32Array;
  rightEyeViewMatrix: Float32Array;
  rightEyeProjectionMatrix: Float32Array;
  halfFovInRadians: number;
  ipdMeters: number;
  /** Debug-only raw OpenVR left controller position, drawn directly by Raylib. */
  raylibDebugLeftControllerPosition?: Float32Array;
};

export type {
  DirectOpenVrControllerPose,
  DirectOpenVrHmdPose,
  DirectOpenVrInputSnapshot,
} from "./directOpenVrInputSource.ts";

const POLL_INTERVAL_MS = 16;
const XR_CONNECT_RETRY_MS = 16;
const XR_CONNECT_TIMEOUT_MS = 1000;
const XR_CONNECT_ERROR_FRAGMENT = "not connected to three.js";
type SupportedSessionMode = "immersive-vr" | "immersive-ar";

function getReferenceSpaceType(sessionMode: SupportedSessionMode): XRReferenceSpaceType {
  return sessionMode === "immersive-ar" ? "local" : "local-floor";
}

type CaptureMode = "serial" | "parallel";

function getCaptureMode(): CaptureMode {
  const configured = Deno.args
    .find((arg) => arg.startsWith("--webxr-capture="))
    ?.split("=", 2)[1]
    ?.trim()
    .toLowerCase();
  switch (configured) {
    case "parallel":
      return "parallel";
    case "serial":
    case undefined:
    case "":
      return "serial";
    default:
      LogChannel.log(
        "webxrv2",
        `[webxrhost] unknown --webxr-capture=${configured}, defaulting to serial`,
      );
      return "serial";
  }
}

type ReadbackMode = "split" | "stereo";

function getReadbackMode(): ReadbackMode {
  const configured = Deno.args
    .find((arg) => arg.startsWith("--webxr-readback="))
    ?.split("=", 2)[1]
    ?.trim()
    .toLowerCase();
  switch (configured) {
    case "split":
      return "split";
    case "stereo":
    case undefined:
    case "":
      return "stereo";
    default:
      LogChannel.log(
        "webxrv2",
        `[webxrhost] unknown --webxr-readback=${configured}, defaulting to stereo`,
      );
      return "stereo";
  }
}

type QueueDebugMode = "off" | "sync";

function getQueueDebugMode(): QueueDebugMode {
  const configured = Deno.args
    .find((arg) => arg.startsWith("--webxr-queue-debug="))
    ?.split("=", 2)[1]
    ?.trim()
    .toLowerCase();
  switch (configured) {
    case "sync":
      return "sync";
    case "off":
    case undefined:
    case "":
      return "off";
    default:
      LogChannel.log(
        "webxrv2",
        `[webxrhost] unknown --webxr-queue-debug=${configured}, defaulting to off`,
      );
      return "off";
  }
}

const DEFAULT_READBACK_RING_SIZE = 3;

function getReadbackRingSize(): number {
  const configured = Deno.args
    .find((arg) => arg.startsWith("--webxr-ring-size="))
    ?.split("=", 2)[1]
    ?.trim();
  if (!configured) {
    return DEFAULT_READBACK_RING_SIZE;
  }
  const parsed = Number.parseInt(configured, 10);
  if (!Number.isFinite(parsed) || parsed < 2 || parsed > 8) {
    LogChannel.log(
      "webxrv2",
      `[webxrhost] invalid --webxr-ring-size=${configured}, defaulting to ${DEFAULT_READBACK_RING_SIZE}`,
    );
    return DEFAULT_READBACK_RING_SIZE;
  }
  return parsed;
}

/**
 * `deno run ... --webxr-log-slow-frames` logs throttled messages when the wall interval between
 * XR rAF callbacks exceeds ~1.3× nominal frame time (after warmup). Use with
 * `GETWEBXRSTATUS` metrics when crash mode stays quiet but motion still judders.
 */
export function getLogSlowXrFrames(): boolean {
  const raw = Deno.args.find((a) => a.startsWith("--webxr-log-slow-frames"));
  if (raw == null) {
    return false;
  }
  const v = raw.split("=", 2)[1]?.trim().toLowerCase();
  if (v === "0" || v === "false" || v === "off" || v === "no") {
    return false;
  }
  return true;
}

function getWebxrFrameLogsEnabled(): boolean {
  const raw = Deno.args.find((a) => a.startsWith("--webxr-frame-logs"));
  if (raw == null) {
    return false;
  }
  const v = raw.split("=", 2)[1]?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

/**
 * The scheduler probe wraps every R3F job and is intentionally opt-in: even
 * with its log timer disabled, collecting timings on every callback is visible
 * under CPU contention and creates needless Map/object traffic.
 */
function getR3fSchedulerTimingEnabled(): boolean {
  const raw = Deno.args.find((a) => a.startsWith("--webxr-r3f-job-logs"));
  if (raw == null) {
    return false;
  }
  const v = raw.split("=", 2)[1]?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

const DEFAULT_XRAF_STRICT_INTERVAL_MULT = 1.12;
/**
 * Timer-driven XR frames start this long after vsync, so a typical frame (~4 ms) has published
 * its scene well before the decoupled renderer samples poses just after the next vsync.
 */
const TIMER_RAF_VSYNC_PHASE_MS = 4;

/**
 * Tunes `xr-raf-strict` (default ~1.12 = first noticeable gap vs nominal refresh).
 * Example: `deno run ... --webxr-raf-strict-mult=1.08`
 */
export function getXrRafStrictIntervalMultiplier(): number {
  const raw = Deno.args
    .find((a) => a.startsWith("--webxr-raf-strict-mult="))
    ?.split("=", 2)[1]
    ?.trim();
  if (raw == null || raw === "") {
    return DEFAULT_XRAF_STRICT_INTERVAL_MULT;
  }
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n) || n <= 1.0 || n > 2.5) {
    LogChannel.log(
      "webxrv2",
      `[webxrhost] invalid --webxr-raf-strict-mult=${raw}, using ${DEFAULT_XRAF_STRICT_INTERVAL_MULT}`,
    );
    return DEFAULT_XRAF_STRICT_INTERVAL_MULT;
  }
  return n;
}

/**
 * When the OpenVR/startup path does not pass `nominalHmdDisplayHz` but you know the headset (e.g.
 * 75 Hz), set `deno run ... --webxr-fallback-nominal-hz=75` so rAF expect/strict thresholds use
 * 1000/75 ms instead of the 90 Hz fallback.
 */
function getWebxrFallbackNominalHzFromArgs(): number | null {
  const raw = Deno.args
    .find((a) => a.startsWith("--webxr-fallback-nominal-hz="))
    ?.split("=", 2)[1]
    ?.trim();
  if (raw == null || raw === "") {
    return null;
  }
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n) || n < 30 || n > 240) {
    LogChannel.log("webxrv2", `[webxrhost] invalid --webxr-fallback-nominal-hz=${raw}, ignoring`);
    return null;
  }
  return n;
}

/** Per-frame lerp toward raw OpenVR hand position. `0` = off. Aardvark-style default is raw. */
const DEFAULT_WEBXR_CONTROLLER_POS_LERP = 0;

function getWebxrControllerPosLerpFromArgs(): number {
  const raw = Deno.args
    .find((a) => a.startsWith("--webxr-controller-pos-lerp="))
    ?.split("=", 2)[1]
    ?.trim();
  if (raw == null || raw === "") {
    return DEFAULT_WEBXR_CONTROLLER_POS_LERP;
  }
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    LogChannel.log(
      "webxrv2",
      `[webxrhost] invalid --webxr-controller-pos-lerp=${raw}, using ${DEFAULT_WEBXR_CONTROLLER_POS_LERP}`,
    );
    return DEFAULT_WEBXR_CONTROLLER_POS_LERP;
  }
  return n;
}

/**
 * Max hand speed (m/s) between consecutive `applyExternalControllerData` invocations, applied to
 * **raw** OpenVR position before the position lerp. `0` = no cap. Aardvark-style default is raw.
 */
const DEFAULT_WEBXR_CONTROLLER_MAX_HAND_MPS = 0;

function getWebxrControllerMaxHandMpsFromArgs(): number {
  const raw = Deno.args
    .find((a) => a.startsWith("--webxr-controller-max-hand-mps="))
    ?.split("=", 2)[1]
    ?.trim();
  if (raw == null || raw === "") {
    return DEFAULT_WEBXR_CONTROLLER_MAX_HAND_MPS;
  }
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n) || n < 0 || n > 50) {
    LogChannel.log(
      "webxrv2",
      `[webxrhost] invalid --webxr-controller-max-hand-mps=${raw}, using ${DEFAULT_WEBXR_CONTROLLER_MAX_HAND_MPS}`,
    );
    return DEFAULT_WEBXR_CONTROLLER_MAX_HAND_MPS;
  }
  return n;
}

function getWebxrRaylibControllerDebugEnabled(): boolean {
  const raw = Deno.args
    .find((a) => a.startsWith("--webxr-raylib-controller-debug="))
    ?.split("=", 2)[1]
    ?.trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function getWebxrOpenVrPaceFromArgs(): OpenVrOverlayPaceMode {
  const raw = Deno.args
    .find((a) => a.startsWith("--webxr-openvr-pace="))
    ?.split("=", 2)[1]
    ?.trim()
    .toLowerCase();
  if (raw == null || raw === "" || raw === "vsync" || raw === "display") {
    return "vsync";
  }
  if (raw === "fast" || raw === "throughput" || raw === "max") {
    return "fast";
  }
  LogChannel.log("webxrv2", `[webxrhost] unknown --webxr-openvr-pace=${raw}, using vsync`);
  return "vsync";
}

/** `null` = use `nominalHmdDisplayHz` (or 16ms fallback) for the synthetic rAF when no OpenVR pacer. */
function getWebxrPolyfillHzFromArgs(): number | null {
  const raw = Deno.args
    .find((a) => a.startsWith("--webxr-polyfill-hz="))
    ?.split("=", 2)[1]
    ?.trim();
  if (raw == null || raw === "") {
    return null;
  }
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n) || n < 30 || n > 360) {
    LogChannel.log("webxrv2", `[webxrhost] invalid --webxr-polyfill-hz=${raw}, ignoring`);
    return null;
  }
  return n;
}

/**
 * `null` = no cap. `"display"` = use `1000 / nominalHmdDisplayHz` (set in `start`). Else 30-240 = Hz.
 */
function getWebxrSimTickHzFromArgs(): number | "display" | null {
  const raw = Deno.args
    .find((a) => a.startsWith("--webxr-sim-tick-hz="))
    ?.split("=", 2)[1]
    ?.trim();
  if (raw == null || raw === "") {
    return null;
  }
  const low = raw.toLowerCase();
  if (low === "display" || low === "hmd" || low === "nominal" || low === "panel") {
    return "display";
  }
  const n = Number.parseFloat(raw);
  if (Number.isFinite(n) && n >= 30 && n <= 240) {
    return n;
  }
  LogChannel.log(
    "webxrv2",
    `[webxrhost] invalid --webxr-sim-tick-hz=${raw}, not capping sim ticks`,
  );
  return null;
}

/**
 * `deno run ... --webxr-crash-on-dropped-frame=...` (or `=off`) throws on suspect dropped frames
 * so a debugger can break on the Error. Options (comma‑separated):
 * - `vsync` — `OpenVrOverlayFramePacer` display index skip (after first index).
 * - `overlay` — `pumpOverlayFrames` sees `host.frameCount` jump by more than one before upload.
 * - `xr-raf` — wall time between `XRSession` rAF callbacks exceeds ~1.85× nominal frame time
 *   (tolerates heavy jitter; often stays quiet when strict mode would fire).
 * - `xr-raf-strict` — first post‑warmup interval **>** `strictMult ×` nominal (default ~1.12×) —
 *   for catching a single “late” rAF when CPU is within budget but cadence slipped.
 * Shorthands: `all` = vsync+overlay+`xr-raf` (loose). `all-strict` = vsync+overlay+`xr-raf-strict`.
 *
 * Tuning: `--webxr-raf-strict-mult=1.1`, and `--webxr-fallback-nominal-hz=75` if Hz is not in the
 * start payload. Each mode still skips the first `WEBXR_CRASH_ON_DROP_WARMUP_FRAMES` frames
 * (startup ~2 fps is expected).
 */
export function getCrashOnDroppedFrameMode(): {
  vsync: boolean;
  overlay: boolean;
  xrRaf: boolean;
  xrRafStrict: boolean;
} {
  const raw = Deno.args
    .find((a) => a.startsWith("--webxr-crash-on-dropped-frame="))
    ?.split("=", 2)[1]
    ?.trim()
    .toLowerCase();
  if (raw == null || raw === "" || raw === "off") {
    return {
      vsync: false,
      overlay: false,
      xrRaf: false,
      xrRafStrict: false,
    };
  }
  if (raw === "all") {
    return {
      vsync: true,
      overlay: true,
      xrRaf: true,
      xrRafStrict: false,
    };
  }
  if (raw === "all-strict") {
    return {
      vsync: true,
      overlay: true,
      xrRaf: false,
      xrRafStrict: true,
    };
  }
  const parts = raw.split(",").map((s) => s.trim());
  return {
    vsync: parts.includes("vsync"),
    overlay: parts.includes("overlay"),
    xrRaf: parts.includes("xr-raf") || parts.includes("raf"),
    xrRafStrict: parts.includes("xr-raf-strict"),
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isXrConnectionRace(error: unknown): boolean {
  return error instanceof Error && error.message.includes(XR_CONNECT_ERROR_FRAGMENT);
}

type XrControllerBridge = {
  position?: { set?: (x: number, y: number, z: number) => void };
  quaternion?: { set?: (x: number, y: number, z: number, w: number) => void };
  connected?: boolean;
  updateButtonValue?: (id: string, value: number) => void;
};

type XrHandBridge = {
  position?: { set?: (x: number, y: number, z: number) => void };
  quaternion?: { set?: (x: number, y: number, z: number, w: number) => void };
  connected?: boolean;
  updatePinchValue?: (value: number) => void;
  setCustomJointMatrices?: (matrices: Float32Array, radii?: Float32Array) => void;
  setCustomGripMatrix?: (matrix: Float32Array) => void;
  clearCustomJointPoses?: () => void;
};

type XrDeviceBridge = {
  installRuntime: (options: unknown) => void;
  position?: { set?: (x: number, y: number, z: number) => void };
  quaternion?: { set?: (x: number, y: number, z: number, w: number) => void };
  primaryInputMode?: "controller" | "hand";
  setHandInputMode?: (handedness: "left" | "right", mode: "controller" | "hand") => void;
  getHandInputMode?: (handedness: "left" | "right") => "controller" | "hand";
  controllers?: {
    left?: XrControllerBridge;
    right?: XrControllerBridge;
  };
  hands?: {
    left?: XrHandBridge;
    right?: XrHandBridge;
  };
};

type XrPoseOnlyRenderer = {
  xr: XrPoseOnlyManager;
  backend: { isWebGPUBackend: true };
  domElement: unknown;
  hasInitialized: () => true;
  init: () => Promise<void>;
  render: (scene: THREE.Object3D, camera: THREE.Camera) => void;
  setSize: (width: number, height: number) => void;
  getSize: (target: THREE.Vector2) => THREE.Vector2;
  setPixelRatio: (value: number) => void;
  getPixelRatio: () => number;
  setViewport: (...args: unknown[]) => void;
  getViewport: (target: THREE.Vector4) => THREE.Vector4;
  setScissor: (...args: unknown[]) => void;
  getScissor: (target: THREE.Vector4) => THREE.Vector4;
  setScissorTest: (value: boolean) => void;
  getScissorTest: () => boolean;
  setClearColor: (...args: unknown[]) => void;
  getClearColor: (target: THREE.Color) => THREE.Color;
  getClearAlpha: () => number;
  clear: (...args: unknown[]) => void;
  setAnimationLoop: (callback: XRFrameRequestCallback | null) => void;
  dispose: () => void;
  initialized: true;
};

class XrPoseOnlyManager extends EventTarget {
  enabled = true;
  isPresenting = false;
  cameraAutoUpdate = true;
  private foveation = 0;
  private referenceSpaceType: XRReferenceSpaceType = "local-floor";
  private session: XRSession | null = null;
  private referenceSpace: XRReferenceSpace | null = null;
  private hasCompleteStereoPoseValue = false;
  private incompleteStereoPoseLogged = false;
  private readonly camera = new THREE.ArrayCamera([
    new THREE.PerspectiveCamera(),
    new THREE.PerspectiveCamera(),
  ]);

  setReferenceSpaceType(type: XRReferenceSpaceType) {
    this.referenceSpaceType = type;
  }

  async setSession(session: XRSession | null) {
    if (this.session === session) {
      return;
    }
    if (!session) {
      this.session = null;
      this.referenceSpace = null;
      this.hasCompleteStereoPoseValue = false;
      this.incompleteStereoPoseLogged = false;
      this.isPresenting = false;
      this.dispatchEvent(new Event("sessionend"));
      return;
    }

    this.session = session;
    this.hasCompleteStereoPoseValue = false;
    this.incompleteStereoPoseLogged = false;
    this.referenceSpace = await session.requestReferenceSpace(this.referenceSpaceType);
    const bindingCtor = (globalThis as unknown as {
      XRGPUBinding?: new (session: XRSession, device: unknown) => {
        createProjectionLayer: (init?: Record<string, unknown>) => XRLayer;
      };
    }).XRGPUBinding;
    if (!bindingCtor) {
      throw new Error("XRGPUBinding unavailable for pose-only WebXR renderer");
    }
    const binding = new bindingCtor(session, createPoseOnlyGpuDevice());
    session.updateRenderState({
      layers: [binding.createProjectionLayer({ textureType: "texture-array" })],
    });
    this.isPresenting = true;
    this.dispatchEvent(new Event("sessionstart"));
  }

  getSession(): XRSession | null {
    return this.session;
  }

  getReferenceSpace(): XRReferenceSpace | null {
    return this.referenceSpace;
  }

  getReferenceSpaceType(): XRReferenceSpaceType {
    return this.referenceSpaceType;
  }

  getBaseLayer(): XRLayer | null {
    return this.session?.renderState.layers?.[0] ?? this.session?.renderState.baseLayer ?? null;
  }

  setFoveation(value: number) {
    this.foveation = value;
  }

  getFoveation(): number {
    return this.foveation;
  }

  setAnimationLoop(_callback: XRFrameRequestCallback | null) {
    // WebXRHost owns the manual XR rAF loop.
  }

  updateFromFrame(frame: XRFrame) {
    const referenceSpace = this.referenceSpace;
    if (!referenceSpace) {
      return;
    }
    const pose = frame.getViewerPose(referenceSpace);
    if (!pose) {
      return;
    }

    const cameras = this.camera.cameras as THREE.PerspectiveCamera[];
    // View order is not guaranteed by WebXR, and the Quest can re-report views
    // after a sleep/resume. Select by eye label and only fall back to array
    // order for runtimes that leave `eye` as "none".
    const leftView = pose.views.find((view) => view.eye === "left") ??
      (pose.views[0]?.eye === "none" ? pose.views[0] : undefined);
    const rightView = pose.views.find((view) => view.eye === "right") ??
      (pose.views[1]?.eye === "none" ? pose.views[1] : undefined);
    if (!leftView || !rightView || !cameras[0] || !cameras[1]) {
      // Headset sleep/resume can transiently expose only one eye. Updating one
      // camera would publish a mismatched stereo pair and can leave that eye black.
      if (!this.incompleteStereoPoseLogged) {
        this.incompleteStereoPoseLogged = true;
        LogChannel.log(
          "webxrv2",
          `[webxrhost] incomplete stereo pose views=${pose.views.length}; holding last complete pair`,
        );
      }
      return;
    }
    if (this.incompleteStereoPoseLogged) {
      this.incompleteStereoPoseLogged = false;
      LogChannel.log("webxrv2", "[webxrhost] complete stereo pose restored");
    }
    for (let i = 0; i < 2; i++) {
      const view = i === 0 ? leftView : rightView;
      const camera = cameras[i]!;
      camera.matrix.fromArray(view.transform.matrix);
      camera.matrix.decompose(camera.position, camera.quaternion, camera.scale);
      camera.matrixWorld.copy(camera.matrix);
      camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
      camera.projectionMatrix.fromArray(view.projectionMatrix);
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
      camera.updateMatrixWorld(true);
    }

    this.camera.matrix.fromArray(pose.transform.matrix);
    this.camera.matrix.decompose(this.camera.position, this.camera.quaternion, this.camera.scale);
    this.camera.matrixWorld.copy(this.camera.matrix);
    this.camera.matrixWorldInverse.copy(this.camera.matrixWorld).invert();
    this.camera.updateMatrixWorld(true);
    this.hasCompleteStereoPoseValue = true;
  }

  hasCompleteStereoPose(): boolean {
    return this.hasCompleteStereoPoseValue;
  }

  getCamera(): THREE.ArrayCamera {
    return this.camera;
  }

  updateCamera(_camera: THREE.PerspectiveCamera) {
    // updateFromFrame already owns the XR camera matrices.
  }
}

function createPoseOnlyGpuDevice() {
  const texture = {
    createView: () => ({}),
    destroy: () => {},
  };
  return {
    createTexture: () => texture,
  };
}

function createXrPoseOnlyRenderer(
  canvas: unknown,
  width: number,
  height: number,
): XrPoseOnlyRenderer {
  const xr = new XrPoseOnlyManager();
  const size = new THREE.Vector2(width, height);
  const viewport = new THREE.Vector4(0, 0, width, height);
  const scissor = new THREE.Vector4(0, 0, width, height);
  const clearColor = new THREE.Color(0, 0, 0);
  let pixelRatio = 1;
  let clearAlpha = 1;
  let scissorTest = false;
  return {
    xr,
    backend: { isWebGPUBackend: true },
    domElement: canvas,
    hasInitialized: () => true,
    init: async () => {},
    render: (scene, camera) => {
      if (scene.matrixWorldAutoUpdate === true) {
        scene.updateMatrixWorld();
      }
      if (camera.parent === null && camera.matrixWorldAutoUpdate === true) {
        camera.updateMatrixWorld();
      }
    },
    setSize: (nextWidth, nextHeight) => {
      size.set(nextWidth, nextHeight);
      viewport.set(0, 0, nextWidth, nextHeight);
      scissor.set(0, 0, nextWidth, nextHeight);
    },
    getSize: (target) => target.copy(size),
    setPixelRatio: (value) => {
      pixelRatio = value;
    },
    getPixelRatio: () => pixelRatio,
    setViewport: (...args) => {
      if (args.length >= 4) {
        viewport.set(Number(args[0]), Number(args[1]), Number(args[2]), Number(args[3]));
      } else if (args[0] instanceof THREE.Vector4) {
        viewport.copy(args[0]);
      }
    },
    getViewport: (target) => target.copy(viewport),
    setScissor: (...args) => {
      if (args.length >= 4) {
        scissor.set(Number(args[0]), Number(args[1]), Number(args[2]), Number(args[3]));
      } else if (args[0] instanceof THREE.Vector4) {
        scissor.copy(args[0]);
      }
    },
    getScissor: (target) => target.copy(scissor),
    setScissorTest: (value) => {
      scissorTest = value;
    },
    getScissorTest: () => scissorTest,
    setClearColor: (...args) => {
      if (args[0] instanceof THREE.Color) {
        clearColor.copy(args[0]);
      } else if (args[0] != null) {
        clearColor.set(args[0] as THREE.ColorRepresentation);
      }
      if (typeof args[1] === "number") {
        clearAlpha = args[1];
      }
    },
    getClearColor: (target) => target.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    clear: () => {},
    setAnimationLoop: () => {},
    dispose: () => {
      void xr.setSession(null);
    },
    initialized: true,
  };
}

function createStructBuffer<T>(byteSize: number): {
  pointer: Deno.PointerValue<T>;
  view: DataView<ArrayBuffer>;
} {
  const buffer = new ArrayBuffer(byteSize);
  return {
    pointer: Deno.UnsafePointer.of(buffer) as Deno.PointerValue<T>,
    view: new DataView(buffer),
  };
}

/** Neutral OpenVR action payloads for the emulated-controller bridge; mutated in place per tick. */
function createEmulatedPoseData(): OpenVrPoseActionData {
  return {
    bActive: 0,
    activeOrigin: 0n,
    pose: {
      mDeviceToAbsoluteTracking: { m: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] },
      vVelocity: { v: [0, 0, 0] },
      vAngularVelocity: { v: [0, 0, 0] },
      eTrackingResult: 0,
      bPoseIsValid: 0,
      bDeviceIsConnected: 0,
    },
  };
}

function createEmulatedDigitalActionData(): OpenVrDigitalActionData {
  return {
    bActive: 0,
    activeOrigin: 0n,
    bState: 0,
    bChanged: 0,
    fUpdateTime: 0,
  };
}

function writeDigitalActionData(
  target: OpenVrDigitalActionData,
  controller: DirectOpenVrControllerPose | null,
  button: "trigger" | "grab",
): void {
  target.bActive = controller ? 1 : 0;
  target.bState = controller?.[button] ?? 0;
}

/** 3x4 row-major tracking matrix of `quaternion`/`position`, written into `matrix` in place. */
function writeQuaternionToMatrix3x4(
  matrix: number[][],
  quaternion: Float32Array,
  position: Float32Array,
): void {
  const x = quaternion[0]!;
  const y = quaternion[1]!;
  const z = quaternion[2]!;
  const w = quaternion[3]!;
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;

  const r0 = matrix[0]!;
  r0[0] = 1 - 2 * (yy + zz);
  r0[1] = 2 * (xy - wz);
  r0[2] = 2 * (xz + wy);
  r0[3] = position[0]!;
  const r1 = matrix[1]!;
  r1[0] = 2 * (xy + wz);
  r1[1] = 1 - 2 * (xx + zz);
  r1[2] = 2 * (yz - wx);
  r1[3] = position[1]!;
  const r2 = matrix[2]!;
  r2[0] = 2 * (xz - wy);
  r2[1] = 2 * (yz + wx);
  r2[2] = 1 - 2 * (xx + yy);
  r2[3] = position[2]!;
}

export type TrackedDevicePoint = {
  index: number;
  deviceClass: "hmd" | "controller" | "tracker";
  x: number;
  y: number;
  z: number;
};

let activeVrSystemForPoses: OpenVR.IVRSystem | null = null;
let sharedPoseArrayBuffer: ArrayBuffer | null = null;

function setActiveVrSystemPointer(pointer: number | bigint | null): void {
  if (pointer == null) {
    activeVrSystemForPoses = null;
    return;
  }
  const ptr = Deno.UnsafePointer.create(typeof pointer === "bigint" ? pointer : BigInt(pointer));
  activeVrSystemForPoses = ptr ? new OpenVR.IVRSystem(ptr) : null;
}

/**
 * Reads all currently tracked OpenVR HMD, controller, and generic tracker positions
 * in PetPlay's anchored {@link playspaceFrame} (ignoring base stations / tracking references).
 */
export function readAllTrackedDevicePositions(): TrackedDevicePoint[] {
  const vrSystem = activeVrSystemForPoses;
  if (!vrSystem) return [];
  if (!sharedPoseArrayBuffer) {
    sharedPoseArrayBuffer = new ArrayBuffer(
      OpenVR.TrackedDevicePoseStruct.byteSize * OpenVR.k_unMaxTrackedDeviceCount,
    );
  }
  const posePtr = Deno.UnsafePointer.of(sharedPoseArrayBuffer) as Deno.PointerValue<
    OpenVR.TrackedDevicePose
  >;
  const readRaw = playspaceFrame.active;
  vrSystem.GetDeviceToAbsoluteTrackingPose(
    playspaceFrame.universe,
    0.0,
    posePtr,
    OpenVR.k_unMaxTrackedDeviceCount,
  );
  const stride = OpenVR.TrackedDevicePoseStruct.byteSize;
  const out: TrackedDevicePoint[] = [];
  for (let i = 0; i < OpenVR.k_unMaxTrackedDeviceCount; i++) {
    const cls = vrSystem.GetTrackedDeviceClass(i);
    let deviceClass: TrackedDevicePoint["deviceClass"] | null = null;
    if (cls === OpenVR.TrackedDeviceClass.TrackedDeviceClass_HMD) {
      deviceClass = "hmd";
    } else if (cls === OpenVR.TrackedDeviceClass.TrackedDeviceClass_Controller) {
      deviceClass = "controller";
    } else if (cls === OpenVR.TrackedDeviceClass.TrackedDeviceClass_GenericTracker) {
      deviceClass = "tracker";
    }
    if (!deviceClass) continue;

    const view = new DataView(sharedPoseArrayBuffer, i * stride, stride);
    const pose = OpenVR.TrackedDevicePoseStruct.read(
      view,
    ) as unknown as OpenVR.TrackedDevicePose;
    if (!pose.bDeviceIsConnected || !pose.bPoseIsValid) continue;

    const m = pose.mDeviceToAbsoluteTracking.m as number[][];
    if (readRaw) playspaceFrame.poseRowsFromRaw(m);
    const x = m[0]![3]!;
    const y = m[1]![3]!;
    const z = m[2]![3]!;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    out.push({ index: i, deviceClass, x, y, z });
  }
  return out;
}

export class WebXRHost {
  private running = false;
  private frameCount = 0;
  private inspected = false;
  private inspectionPending = false;
  private lastInspection: NonBlackPixelReport | null = null;
  private lastError: Error | null = null;
  private root: ReturnType<typeof createRoot> | null = null;
  private rootStore: { getState: () => unknown } | null = null;
  private renderer: THREE.WebGPURenderer | XrPoseOnlyRenderer | null = null;
  private xrDevice: XrDeviceBridge | null = null;
  private session: XRSession | null = null;
  private surfaceHost: WebXRSurfaceHost | null = null;
  private device: GPUDevice | null = null;
  private overlayUploadFormat: OverlayUploadFormat = "rgba";
  private lastLayerInfo: string | null = null;
  /**
   * Reused OpenVR-shaped controller payloads.
   *
   * `updateEmulatedControllersFromOpenVr` runs on every XR tick, and its values are consumed
   * synchronously by {@link updateControllerState}. The objects
   * are therefore rewritten in place each tick: a consumer that wants to retain them (none does
   * today — `petplay/webxr.ts` passes `undefined`) must copy first.
   */
  private readonly emulatedControllerFrame: ExternalControllerData = [
    createEmulatedPoseData(),
    createEmulatedPoseData(),
    createEmulatedDigitalActionData(),
    createEmulatedDigitalActionData(),
    createEmulatedDigitalActionData(),
    createEmulatedDigitalActionData(),
  ];
  private lastXrCallbackAt = 0;
  private lastHeartbeatAt = 0;
  private xrFrameRequestActive = false;
  private width = 1600;
  private height = 900;
  private vrSystemPointer: number | bigint | null = null;
  private disableOpenVrHmdPose = false;
  private sessionMode: SupportedSessionMode = "immersive-vr";
  private alphaEnabled = false;
  private layerReadyLogged = false;
  private debugWindowEnabled = false;
  private outputLeftReadbackRing: TextureReadbackRing | null = null;
  private outputRightReadbackRing: TextureReadbackRing | null = null;
  private outputStereoReadbackRing: StereoTextureReadbackRing | null = null;
  private xrFpsCounter = new FpsCounter();
  private frameLogsEnabled = false;
  private lastFpsLogAt = 0;
  private lastPerfLogAt = 0;
  /** Time between `session.requestAnimationFrame` invocations (wall clock; reflects compositor rate). */
  private lastXrSessionRafWallAt = 0;
  private xrSessionRafWallIntervalMetric = new IntervalMetric();
  /** Wall time for the full XR rAF tick (after this, `requestAnimationFrame` is scheduled). */
  private xrAdvanceMetric = new IntervalMetric();
  /** `updateEmulatedHeadsetFromOpenVr` */
  private xrHmdEmulationMetric = new IntervalMetric();
  /** `applyExternalControllerData` */
  private xrControllerApplyMetric = new IntervalMetric();
  /** R3F `advance(time)` only (useFrame + internal render path). */
  private xrR3fAdvanceMetric = new IntervalMetric();
  /** `captureShadowPoseFromRenderer` */
  private xrShadowPoseMetric = new IntervalMetric();
  private captureMetric = new IntervalMetric();
  private readySignalMetric = new IntervalMetric();
  private readbackMetric = new IntervalMetric();
  private queueAgeMetric = new IntervalMetric();
  private gpuReadyMetric = new IntervalMetric();
  private shelfMetric = new IntervalMetric();
  private mapRangeMetric = new IntervalMetric();
  private readonly captureMode: CaptureMode = getCaptureMode();
  private readonly readbackMode: ReadbackMode = getReadbackMode();
  private readonly queueDebugMode: QueueDebugMode = getQueueDebugMode();
  private readonly ringSize: number = getReadbackRingSize();
  private skipWebGpuXrDraw = false;
  private nominalHmdDisplayHz: number | null = null;
  /**
   * When set, at least this many ms between `session.requestAnimationFrame` sim ticks
   * (reduces 200+ Hz sim vs ~75 Hz display judder with `--webxr-openvr-pace=fast`).
   */
  private xrSimTickMinIntervalMs: number | null = null;
  private xrSimTickDelayTimeout: ReturnType<typeof setTimeout> | null = null;
  private openVrOverlayPacer: OpenVrOverlayFramePacer | null = null;
  /**
   * When true, OpenVR pacing + IVRInput + `syncEmulatedDevicePosesToSpaces` run from IWER
   * `onBeforeFrameStart` (see iwer `XRSession.ts`), not from the session rAF tick — Aardvark order.
   */
  private openVrDrivenBeforeIwerFrameStart = false;
  /** Set in `start` from `getCrashOnDroppedFrameMode().xrRaf` (1.85× nominal). */
  private crashOnDroppedXrRaf = false;
  /** Set in `start` from `getCrashOnDroppedFrameMode().xrRafStrict` (default ~1.12× nominal). */
  private crashOnDroppedXrRafStrict = false;
  private xrRafStrictIntervalMult = DEFAULT_XRAF_STRICT_INTERVAL_MULT;
  private logSlowXrFrames = false;
  private lastSlowXrFrameLogAt = 0;
  private xrRafMaxIntervalMs = 0;
  private xrRafSlowFrameCount = 0;
  readonly frameDropRecorder = new FrameDropRecorder({
    capacity: 64,
    readContext: () => ({
      windowLayerVisible: getWindowLayerVisible(),
      toolEditMode: getToolEditMode(),
      settingsOpen: isSettingsWindowOpen(),
      grabbing: isHandGrabbing("left") || isHandGrabbing("right"),
      activeSprings: getActiveSpringCount(),
    }),
  });
  private vrCompositorPointer: number | bigint | null = null;
  private vrInputPointer: number | bigint | null = null;
  /** r3f clock in external-pacer mode: vsync index → ms, see {@link stepExternalFrame}. */
  private externalFrameTime = 0;
  private externalFrameIndexBase: bigint | null = null;
  private externalFrameTimeBase = 0;
  private externalXrTickRequested = false;
  private requestExternalXrTick: (() => void) | null = null;
  private useExternalPacerTiming = false;
  private onBeforeExternalControllerApply: (() => void) | undefined;
  private latestShadowPose: {
    lookRotation: Float32Array;
    viewerPosition: Float32Array;
    viewerQuaternion: Float32Array;
    leftEyePosition: Float32Array;
    leftEyeQuaternion: Float32Array;
    leftEyeViewMatrix: Float32Array;
    leftEyeProjectionMatrix: Float32Array;
    rightEyePosition: Float32Array;
    rightEyeQuaternion: Float32Array;
    rightEyeViewMatrix: Float32Array;
    rightEyeProjectionMatrix: Float32Array;
    halfFovInRadians: number;
    ipdMeters: number;
  } | null = null;
  private desktopViewControlEnabled = false;
  private desktopViewOffset: [number, number, number] = [0, 0, 0];
  private desktopDirectShadowPoseAuthoritative = false;

  /** Lerp `α` per XR frame toward raw pose position (`--webxr-controller-pos-lerp`, `0` = raw). */
  private readonly emulatedControllerPosLerp = getWebxrControllerPosLerpFromArgs();
  private readonly emulatedControllerMaxHandMps = getWebxrControllerMaxHandMpsFromArgs();
  private readonly raylibDebugControllerCube = getWebxrRaylibControllerDebugEnabled();
  /** App-wide single source of OpenVR HMD + controller pose (allocation-free). */
  private readonly directOpenVrInputSource = new DirectOpenVrInputSource();
  private playspaceMover: PlayspaceMover | null = null;
  /** Kept to retry {@link PlayspaceMover.tryCreate} until SteamVR has a standing zero pose. */
  private vrChaperoneSetupPointer: number | bigint | null = null;
  private playspaceMoverRetryAt = 0;
  private renderGripOffsets: Partial<Record<"left" | "right", Float32Array>> = {};
  private directRaylibOpenVrHmdPoseLogged = false;
  private emulatedControllerApplyPrevWallAt = 0;
  private readonly emulatedControllerPosLeft = new THREE.Vector3();
  private readonly emulatedControllerPosRight = new THREE.Vector3();
  private readonly emulatedControllerRawPrevLeft = new THREE.Vector3();
  private readonly emulatedControllerRawPrevRight = new THREE.Vector3();
  private emulatedControllerPosInited: { left: boolean; right: boolean } = {
    left: false,
    right: false,
  };
  private emulatedHandModeActive: { left: boolean; right: boolean } = {
    left: false,
    right: false,
  };
  private emulatedHandLastSeenAt: { left: number; right: number } = {
    left: 0,
    right: 0,
  };
  private readonly tempEmulatedControllerPosTarget = new THREE.Vector3();
  private readonly tempEmulatedControllerRawDelta = new THREE.Vector3();

  /**
   * When neither the OpenVR overlay pacer nor an external loop drives frames (the decoupled
   * renderer), the rAF timer still needs the headset's vsync or it drifts below display rate.
   */
  private createTimerVsyncClock(periodMs: number): WebXrHostPolyfillOptions["vsyncClock"] {
    if (this.openVrOverlayPacer != null || this.useExternalPacerTiming) return undefined;
    const sampler = tryCreateOpenVrOverlayFramePacer(
      this.vrSystemPointer,
      null,
      true,
      false,
      "vsync",
      "webxrhost-raf-clock",
    );
    if (sampler == null) return undefined;
    return {
      sample: () => sampler.sampleVsyncPhase(),
      periodMs,
      phaseMs: TIMER_RAF_VSYNC_PHASE_MS,
      onRefreshPaced: (refreshPaced, indexHz) =>
        LogChannel.log(
          "webxrv2",
          refreshPaced
            ? `[webxrhost] vsync index at ${indexHz.toFixed(1)} Hz (app-limited): frames timer-paced at refresh, ${
              (1000 / periodMs).toFixed(1)
            } Hz`
            : `[webxrhost] vsync index at ${indexHz.toFixed(1)} Hz: frames follow vsync again`,
        ),
    };
  }

  async start(options: StartOptions = {}) {
    if (this.running) {
      return;
    }

    if (this.xrSimTickDelayTimeout != null) {
      clearTimeout(this.xrSimTickDelayTimeout);
      this.xrSimTickDelayTimeout = null;
    }
    this.xrSimTickMinIntervalMs = null;

    this.frameCount = 0;
    this.xrFpsCounter.reset();
    this.inspected = false;
    this.inspectionPending = false;
    this.lastInspection = null;
    this.lastError = null;
    this.lastLayerInfo = null;
    this.lastXrCallbackAt = 0;
    this.lastXrSessionRafWallAt = 0;
    this.externalFrameTime = 0;
    this.externalFrameIndexBase = null;
    this.externalFrameTimeBase = 0;
    this.externalXrTickRequested = false;
    this.requestExternalXrTick = null;
    this.lastSlowXrFrameLogAt = 0;
    this.xrRafMaxIntervalMs = 0;
    this.xrRafSlowFrameCount = 0;
    this.frameDropRecorder.reset();
    this.lastHeartbeatAt = 0;
    this.lastFpsLogAt = 0;
    this.lastPerfLogAt = 0;
    this.frameLogsEnabled = getWebxrFrameLogsEnabled();
    this.layerReadyLogged = false;
    this.resetEmulatedControllerPositionSmoothing();
    this.xrSessionRafWallIntervalMetric.reset();
    this.xrAdvanceMetric.reset();
    this.xrHmdEmulationMetric.reset();
    this.xrControllerApplyMetric.reset();
    this.xrR3fAdvanceMetric.reset();
    this.xrShadowPoseMetric.reset();
    this.captureMetric.reset();
    this.readySignalMetric.reset();
    this.readbackMetric.reset();
    this.queueAgeMetric.reset();
    this.gpuReadyMetric.reset();
    this.shelfMetric.reset();
    this.mapRangeMetric.reset();
    this.width = options.width ?? 1600;
    this.height = options.height ?? 900;
    this.debugWindowEnabled = options.debugWindow ?? false;
    this.skipWebGpuXrDraw = Boolean(options.skipWebGpuXrDraw) && !this.debugWindowEnabled;
    const nominalFromPayload = options.nominalHmdDisplayHz ?? null;
    const nominalFromFallbackCli = nominalFromPayload == null
      ? getWebxrFallbackNominalHzFromArgs()
      : null;
    this.nominalHmdDisplayHz = nominalFromPayload ?? nominalFromFallbackCli ?? null;
    if (nominalFromFallbackCli != null) {
      LogChannel.log(
        "webxrv2",
        `[webxrhost] --webxr-fallback-nominal-hz=${nominalFromFallbackCli} (rAF strict/loose expect ms)`,
      );
    }
    {
      const simFromOpt = options.simTickHz;
      const simFromArg = getWebxrSimTickHzFromArgs();
      const simMode: number | "display" | null = simFromOpt !== undefined ? simFromOpt : simFromArg;
      if (simMode === "display") {
        const nom = this.nominalHmdDisplayHz;
        this.xrSimTickMinIntervalMs = 1000 /
          (nom != null && Number.isFinite(nom) && nom > 0 ? nom : 90);
      } else if (typeof simMode === "number" && simMode > 0) {
        this.xrSimTickMinIntervalMs = 1000 / simMode;
      }
      if (this.xrSimTickMinIntervalMs != null) {
        LogChannel.log(
          "webxrv2",
          `[webxrhost] XR sim tick min ${this.xrSimTickMinIntervalMs.toFixed(2)}ms (~${
            (1000 / this.xrSimTickMinIntervalMs).toFixed(0)
          } Hz) — set --webxr-sim-tick-hz=display or 75 to reduce micro judder when sim (fast pace) outruns the overlay/HMD`,
        );
      }
    }
    this.vrSystemPointer = options.vrSystemPointer ?? null;
    setActiveVrSystemPointer(this.vrSystemPointer);
    this.remoteInputCameras = null;
    this.vrCompositorPointer = options.vrCompositorPointer ?? null;
    this.vrInputPointer = options.vrInputPointer ?? null;
    if (this.vrInputPointer != null) {
      this.directOpenVrInputSource.initialize(this.vrInputPointer, this.vrSystemPointer);
    }
    this.disableOpenVrHmdPose = options.disableOpenVrHmdPose ?? false;
    this.playspaceMover?.dispose();
    // The caller withholds the pointer when another process renders (it reads Standing).
    this.vrChaperoneSetupPointer = this.vrInputPointer == null
      ? null
      : options.vrChaperoneSetupPointer ?? null;
    this.playspaceMover = PlayspaceMover.tryCreate(this.vrChaperoneSetupPointer);
    this.playspaceMoverRetryAt = 0;
    this.onBeforeExternalControllerApply = options.onBeforeExternalControllerApply;
    this.sessionMode = options.sessionMode === "immersive-ar" ? "immersive-ar" : "immersive-vr";
    this.alphaEnabled = options.alpha ?? this.sessionMode === "immersive-ar";
    const useOverlayPacing = options.useOpenVrOverlayFramePacing !== false;
    // Detect raylib mode: if OpenVR pacer is disabled but we have OpenVR pointers, raylib will drive timing
    this.useExternalPacerTiming = options.externalFramePacing ?? (!useOverlayPacing &&
      (this.vrSystemPointer != null || this.vrCompositorPointer != null));
    const crashOnDrop = getCrashOnDroppedFrameMode();
    this.crashOnDroppedXrRaf = crashOnDrop.xrRaf;
    this.crashOnDroppedXrRafStrict = crashOnDrop.xrRafStrict;
    this.xrRafStrictIntervalMult = getXrRafStrictIntervalMultiplier();
    this.logSlowXrFrames = getLogSlowXrFrames();
    const openVrPace = options.openVrPace ?? getWebxrOpenVrPaceFromArgs();
    this.openVrOverlayPacer = tryCreateOpenVrOverlayFramePacer(
      this.vrSystemPointer,
      this.vrCompositorPointer,
      useOverlayPacing,
      crashOnDrop.vsync,
      openVrPace,
      "webxrhost-pacer",
    );
    if (crashOnDrop.vsync || crashOnDrop.overlay || crashOnDrop.xrRaf || crashOnDrop.xrRafStrict) {
      LogChannel.log(
        "webxrv2",
        `[webxrhost] --webxr-crash-on-dropped-frame: vsync=${crashOnDrop.vsync} overlay=${crashOnDrop.overlay} xr-raf=${crashOnDrop.xrRaf} xr-raf-strict=${crashOnDrop.xrRafStrict}${
          crashOnDrop.xrRafStrict
            ? ` (mult=${this.xrRafStrictIntervalMult.toFixed(3)} nominal=${
              this.nominalHmdDisplayHz != null
                ? `${this.nominalHmdDisplayHz.toFixed(0)}Hz`
                : "fallback 90Hz"
            })`
            : ""
        }`,
      );
    }
    if (this.logSlowXrFrames) {
      LogChannel.log(
        "webxrv2",
        "[webxrhost] --webxr-log-slow-frames enabled (throttled soft logs)",
      );
    }
    const hostHeartbeatPollMs = 16;
    const nom = this.nominalHmdDisplayHz;
    const polyfillHzOverride = options.webxrPolyfillHz ?? getWebxrPolyfillHzFromArgs();
    if (this.openVrOverlayPacer != null && polyfillHzOverride != null) {
      LogChannel.log(
        "webxrv2",
        "[webxrhost] --webxr-polyfill-hz ignored when OpenVR pacer is active (rAF delay=0; use --webxr-openvr-pace=fast for a higher sim tick rate)",
      );
    }
    const rafPolyfillIntervalMs =
      polyfillHzOverride != null && Number.isFinite(polyfillHzOverride) && polyfillHzOverride > 0
        ? 1000 / polyfillHzOverride
        : nom != null && Number.isFinite(nom) && nom > 0 && nom < 1000
        ? 1000 / nom
        : 16;
    // External pacer (raylib mode): no rAF timer at all. The Raylib/OpenVR frame loop is the
    // only clock and runs one IWER device frame per frame via `stepExternalFrame`.
    const actualPollIntervalMs = this.useExternalPacerTiming ? 0 : rafPolyfillIntervalMs;
    const polyfill: WebXrHostPolyfillOptions = {
      pollIntervalMs: actualPollIntervalMs,
      openVrVsyncDrivesRaf: this.openVrOverlayPacer != null,
      manual: this.useExternalPacerTiming,
      vsyncClock: this.createTimerVsyncClock(rafPolyfillIntervalMs),
    };
    installWebXRHostPolyfills(this.width, this.height, polyfill);
    LogChannel.log(
      "webxrv2",
      `[webxrhost] rAF ` +
        (this.openVrOverlayPacer != null
          ? (openVrPace === "fast"
            ? "OpenVR fast pace (single GetTimeSinceLastVsync; IWER rAF delay=0)"
            : "OpenVR display pacing (Aardvark-style wait for new vsync index; IWER rAF delay=0)")
          : this.useExternalPacerTiming
          ? "external OpenVR pacer (manual rAF; one IWER frame per Raylib frame)"
          : `polyfill=${rafPolyfillIntervalMs.toFixed(3)}ms (~${
            (1000 / rafPolyfillIntervalMs).toFixed(1)
          }Hz)`) +
        `; IWER XRSession uses global rAF`,
    );

    try {
      const useRealWebGpuRenderer = !this.skipWebGpuXrDraw;
      let device: GPUDevice | ReturnType<typeof createPoseOnlyGpuDevice>;
      let preferredFormat = "bgra8unorm";
      if (useRealWebGpuRenderer) {
        const adapter = await navigator.gpu.requestAdapter();
        assert(adapter, "No WebGPU adapter available");

        const gpuDevice = await adapter.requestDevice();
        preferredFormat = navigator.gpu.getPreferredCanvasFormat();
        this.device = gpuDevice;
        if (this.readbackMode === "stereo") {
          this.outputStereoReadbackRing = new StereoTextureReadbackRing(gpuDevice, this.ringSize);
        } else {
          this.outputLeftReadbackRing = new TextureReadbackRing(gpuDevice, this.ringSize);
          this.outputRightReadbackRing = new TextureReadbackRing(gpuDevice, this.ringSize);
        }
        gpuDevice.addEventListener("uncapturederror", (event: Event) => {
          const gpuEvent = event as Event & {
            error?: { message?: string; constructor?: { name?: string } };
          };
          const errorName = gpuEvent.error?.constructor?.name ?? "GPUError";
          this.lastError = new Error(
            `Uncaptured WebGPU error (${errorName}): ${gpuEvent.error?.message ?? "unknown"}`,
          );
        });
        device = gpuDevice;
      } else {
        this.device = null;
        device = createPoseOnlyGpuDevice();
      }
      this.overlayUploadFormat = preferredFormat.startsWith("bgra") ? "bgra" : "rgba";

      this.surfaceHost = new WebXRSurfaceHost();
      this.surfaceHost.initialize(
        options.title ?? "PetPlay WebXR Host",
        this.width,
        this.height,
        this.debugWindowEnabled,
      );
      LogChannel.log(
        "webxrv2",
        `[webxrhost] surface=${this.width}x${this.height} debugWindow=${
          this.debugWindowEnabled ? "yes" : "no"
        } session=${this.sessionMode} alpha=${
          this.alphaEnabled ? "yes" : "no"
        } capture=${this.captureMode} readback=${this.readbackMode} ringSize=${this.ringSize} queueDebug=${this.queueDebugMode}`,
      );
      const canvas = this.surfaceHost.getCanvas();
      const context = useRealWebGpuRenderer ? this.surfaceHost.getContext() : null;

      const XRDevice = iwerModule.XRDevice as new (
        device: unknown,
        options: Record<string, unknown>,
      ) => XrDeviceBridge;
      const metaQuest3 = iwerModule.metaQuest3;
      // Preserve the same target-ray-to-grip calibration for independent render tracking.
      const layout = (metaQuest3 as {
        controllerConfig?: {
          layout?: Partial<Record<"left" | "right", { gripOffsetMatrix?: ArrayLike<number> }>>;
        };
      }).controllerConfig?.layout;
      this.renderGripOffsets = {};
      for (const hand of ["left", "right"] as const) {
        const offset = layout?.[hand]?.gripOffsetMatrix;
        if (offset) this.renderGripOffsets[hand] = new Float32Array(offset);
      }

      this.xrDevice = new XRDevice(metaQuest3, {
        stereoEnabled: true,
        fovy: 1.9,
        //ipd: 0.068,
        webgpu: {
          canvas,
          device,
          format: preferredFormat,
          width: this.width,
          height: this.height,
          ...(this.debugWindowEnabled
            ? {
              context,
              present: () => this.surfaceHost?.present(),
            }
            : {}),
        },
      });
      // If the eye transforms arrived before the device existed, apply them now.
      this.applyEmulatedIpdFromHeadset();
      this.xrDevice.installRuntime({
        globalObject: globalThis,
        polyfillLayers: false,
      });
      const xrDevWithHook = this.xrDevice as XrDeviceBridge & {
        setBeforeFrameStartHook?: (cb: ((frame: XRFrame) => void) | null | undefined) => void;
      };
      if (typeof xrDevWithHook.setBeforeFrameStartHook === "function") {
        xrDevWithHook.setBeforeFrameStartHook((frame) => {
          this.applyOpenVrTrackingBeforeIwerOnFrameStart(frame);
        });
        this.openVrDrivenBeforeIwerFrameStart = true;
        LogChannel.log(
          "webxrv2",
          "[webxrhost] IWER onBeforeFrameStart: OpenVR runs before tracked-input onFrameStart (Aardvark order)",
        );
      }
      assert((navigator as unknown as { xr?: XRSystem }).xr, "navigator.xr was not installed");

      const store = createXRStore({
        offerSession: false,
        enterGrantedSession: false,
        emulate: false,
        domOverlay: false,
        webgpu: "required",
        bounded: this.sessionMode === "immersive-ar" ? false : undefined,
        controller: {
          right: () =>
            React.createElement(NativeControllerHud, {
              actorId: options.wristMenuActor ?? null,
            }),
          left: () =>
            React.createElement(NativeControllerHud, {
              actorId: options.wristMenuActor ?? null,
            }),
        },
        hand: {
          right: () =>
            React.createElement(NativeHandHud, {
              actorId: options.wristMenuActor ?? null,
            }),
          left: () =>
            React.createElement(NativeHandHud, {
              actorId: options.wristMenuActor ?? null,
            }),
        },
      });

      // @ts-expect-error #TODO
      this.root = createRoot(canvas);

      function patchR3FSchedulerTiming() {
        const scheduler = getScheduler() as any;
        if (scheduler.__petplayTimingPatched) return scheduler.__petplayStats as Map<string, any>;

        const stats = new Map<string, { calls: number; total: number; max: number }>();
        const origRegister = scheduler.register.bind(scheduler);

        scheduler.register = (callback: any, options: any = {}) => {
          const id = options.id ?? "(unknown)";
          const phase = options.phase ?? "update";
          const label = `${phase}:${id}${options.system ? ":system" : ""}`;

          return origRegister((state: any, delta: number) => {
            const t0 = performance.now();
            try {
              return callback(state, delta);
            } finally {
              const dt = performance.now() - t0;
              const s = stats.get(label) ?? { calls: 0, total: 0, max: 0 };
              s.calls++;
              s.total += dt;
              s.max = Math.max(s.max, dt);
              stats.set(label, s);
            }
          }, options);
        };

        scheduler.__petplayTimingPatched = true;
        scheduler.__petplayStats = stats;
        return stats;
      }

      function logR3FSchedulerTiming(
        stats: Map<string, { calls: number; total: number; max: number }>,
      ) {
        const rows = [...stats.entries()]
          .map(([job, s]) => ({
            job,
            calls: s.calls,
            avg: +(s.total / Math.max(1, s.calls)).toFixed(3),
            max: +s.max.toFixed(3),
          }))
          .sort((a, b) => b.avg - a.avg);
        LogChannel.log("r3fjob", JSON.stringify(rows));
      }

      if (getR3fSchedulerTimingEnabled()) {
        const stats = patchR3FSchedulerTiming();
        setInterval(() => logR3FSchedulerTiming(stats), 1000);
        LogChannel.log(
          "webxrv2",
          "[webxrhost] R3F scheduler timing enabled (--webxr-r3f-job-logs)",
        );
      }

      await this.root.configure({
        renderer: (async (props: Record<string, unknown>) => {
          if (!useRealWebGpuRenderer) {
            const renderer = createXrPoseOnlyRenderer(canvas, this.width, this.height);
            renderer.xr.enabled = true;
            renderer.xr.setReferenceSpaceType(getReferenceSpaceType(this.sessionMode));
            renderer.setSize(this.width, this.height);
            this.renderer = renderer;
            LogChannel.log(
              "webxrv2",
              "[webxrhost] using pose-only renderer shim (no WebGPU renderer in raylib-only mode)",
            );
            return renderer;
          }
          const rendererOptions: Record<string, unknown> = {
            ...props,
            canvas,
            device,
            antialias: false,
            alpha: this.alphaEnabled,
            premultipliedAlpha: false,
          };
          if (context) {
            rendererOptions.context = context;
          }
          const renderer = new THREE.WebGPURenderer(rendererOptions);
          renderer.xr.enabled = true;
          renderer.xr.setReferenceSpaceType(getReferenceSpaceType(this.sessionMode));
          renderer.setSize(this.width, this.height);
          await renderer.init();
          this.renderer = renderer;
          return renderer;
        }) as never,
        size: { width: this.width, height: this.height, top: 0, left: 0 },
        dpr: 1,
        frameloop: "never",
        //camera: { position: [0, 0, 0], fov: 75, near: 0.1, far: 100 },
      });

      let sceneMountedResolve!: () => void;
      const sceneMounted = new Promise<void>((resolve) => {
        sceneMountedResolve = resolve;
      });

      function SceneMountedMarker() {
        React.useLayoutEffect(() => {
          sceneMountedResolve();
        }, []);
        return null;
      }

      function NoR3FDefaultRender() {
        useR3FFrame(() => {}, {
          id: "petplay-no-r3f-default-render",
          phase: "render",
        });

        return null;
      }

      class WebXRSceneErrorBoundary extends React.Component<
        { children?: React.ReactNode },
        { failed: boolean }
      > {
        override state = { failed: false };
        static getDerivedStateFromError(): { failed: boolean } {
          return { failed: true };
        }
        override componentDidCatch(error: Error, info: React.ErrorInfo): void {
          const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
          console.error("[webxr] fatal React scene error:", message, info.componentStack ?? "");
          requestProcessCrash(`React scene error: ${error?.message ?? String(error)}`);
        }
        override render(): React.ReactNode {
          return this.state.failed ? null : this.props.children;
        }
      }

      const rootStore = this.root.render(
        React.createElement(
          WebXRSceneErrorBoundary,
          null,
          React.createElement(
            XR,
            { store },
            React.createElement(SceneMountedMarker),
            React.createElement(NoR3FDefaultRender), // for the test
            ...(Deno.env.get("PETPLAY_REMOTE_INPUT_PORT")
              ? [React.createElement(SteamVrRemoteControls, {
                getContext: () => this.getSteamVrInputContext(),
                driverSocket: Deno.env.get("PETPLAY_REMOTE_DRIVER_SOCKET"),
                port: Number(Deno.env.get("PETPLAY_REMOTE_INPUT_PORT")),
                origin: Deno.env.get("PETPLAY_REMOTE_INPUT_ORIGIN"),
              })]
              : []),
            React.createElement(WebXRScene, {
              XROrigin,
              displayOverlayHostActor: options.displayOverlayHostActor ?? null,
              desktopInputActor: options.desktopInputActor ?? null,
              peersActor: options.peersActor ?? null,
              directOpenVrInputSource: this.directOpenVrInputSource,
            }),
          ),
        ),
      );

      const rootId = rootStore.getState().internal.rootId;
      const scheduler = getScheduler() as any;

      LogChannel.log(
        "r3fjob",
        JSON.stringify({
          rootId,
          renderClaimed: scheduler.hasUserJobsInPhase?.("render", rootId),
          jobs: scheduler.getJobIds?.(),
        }),
      );

      this.rootStore = rootStore;
      rootStore.getState().xr.disconnect();

      //await wait(0);
      await sceneMounted;
      advance(performance.now());
      if (this.debugWindowEnabled) {
        this.surfaceHost.present();
      }

      this.session = await this.enterXrWhenReady(
        store as unknown as {
          enterAR: () => Promise<XRSession>;
          enterVR: () => Promise<XRSession>;
        },
        this.sessionMode,
      );
      assert(this.session, `Failed to enter ${this.sessionMode} session`);
      this.running = true;
      this.lastHeartbeatAt = performance.now();
      if (this.skipWebGpuXrDraw) {
        this.inspected = true;
      }
      LogChannel.log(
        "webxrv2",
        `[webxrhost] entered ${this.sessionMode} presenting=${
          this.renderer?.xr.isPresenting ? "yes" : "no"
        } alpha=${this.alphaEnabled ? "yes" : "no"}${
          this.skipWebGpuXrDraw
            ? ' webgpuSceneDraw=no (raylib-only; use overlay "both"/"webgpu" to draw the projection layer)'
            : ""
        }`,
      );
      this.startManualXrFrameLoop(rootStore, this.device);

      while (this.running) {
        if (this.lastError) {
          throw this.lastError;
        }
        const now = performance.now();
        if (now - this.lastHeartbeatAt >= 1000 && this.frameCount === 0) {
          this.lastHeartbeatAt = now;
          const sinceCallback = this.lastXrCallbackAt === 0
            ? -1
            : Math.round(now - this.lastXrCallbackAt);
          LogChannel.log(
            "webxrv2",
            `[webxrhost] heartbeat frameCount=${this.frameCount} presenting=${
              this.renderer?.xr.isPresenting ? "yes" : "no"
            } sinceCallbackMs=${sinceCallback} ${
              describeProjectionLayer(this.session, this.overlayUploadFormat)
            }`,
          );
        }
        await wait(hostHeartbeatPollMs);
      }
    } catch (error) {
      this.lastError = error instanceof Error ? error : new Error(String(error));
      await this.stop();
      throw this.lastError;
    }
  }

  /** Zero-allocation frame counter for hot loops that only need to detect a new XR tick. */
  getFrameCount(): number {
    return this.frameCount;
  }

  getStatus(): WebXRStatus {
    return {
      running: this.running,
      frameCount: this.frameCount,
      xrFps: this.xrFpsCounter.getFps(),
      inspected: this.inspected,
      lastInspection: this.lastInspection,
      error: this.lastError?.message ?? null,
      lastLayerInfo: this.lastLayerInfo ??
        describeProjectionLayer(this.session, this.overlayUploadFormat),
      xrRafMaxIntervalMs: this.xrRafMaxIntervalMs,
      xrRafSlowFrameCount: this.xrRafSlowFrameCount,
      vsyncDisplayFramesSkipped: this.openVrOverlayPacer?.getFramesSkippedCount() ?? 0,
      flightRecorder: this.frameDropRecorder.summary(8),
      desktopViewControlEnabled: this.desktopViewControlEnabled,
      desktopViewOffset: [...this.desktopViewOffset],
    };
  }

  setDesktopViewControlEnabled(enabled: boolean): void {
    this.desktopViewControlEnabled = enabled;
    this.desktopDirectShadowPoseAuthoritative = false;
    if (!enabled) {
      this.desktopViewOffset = [0, 0, 0];
    }
  }

  setDesktopViewOffset(offset: [number, number, number]): void {
    if (!this.desktopViewControlEnabled) {
      this.desktopViewOffset = [0, 0, 0];
      return;
    }
    this.desktopViewOffset = [
      Number.isFinite(offset[0]) ? offset[0] : 0,
      Number.isFinite(offset[1]) ? offset[1] : 0,
      Number.isFinite(offset[2]) ? offset[2] : 0,
    ];
  }

  getDevice(): GPUDevice | null {
    return this.device;
  }

  async stop(options?: { processExit?: boolean }) {
    const processExit = options?.processExit === true;
    this.running = false;
    if (this.xrSimTickDelayTimeout != null) {
      clearTimeout(this.xrSimTickDelayTimeout);
      this.xrSimTickDelayTimeout = null;
    }

    if (this.session) {
      try {
        await this.session.end();
      } catch {
        // Ignore shutdown errors.
      }
      this.session = null;
    }

    if (this.renderer) {
      await this.renderer.setAnimationLoop(null);
      this.skipWebGpuXrDraw = false;
      this.renderer.dispose();
      this.renderer = null;
    }

    if (this.root) {
      const root = this.root;
      this.root = null;
      if (!processExit) {
        // Tear the React tree down while r3f's scheduler root still exists. Unmounting directly
        // removes the root first, and every uikit component's cleanup then requests a layout frame
        // from it: one "[Scheduler] Root not found" warning per component (thousands) on each stop.
        // Taken first: two overlapping stops (the worker's shutdown hooks) both reached the await,
        // and the second's unmount ran on the root the first had already nulled.
        // Skipped on process-exit: native GPU/OpenVR/Raylib/audio resources are cleaned directly
        // by stopWebXR(), and unmounting the R3F/uikit tree right before Deno.exit triggers a V8
        // aarch64 SEGV_ACCERR on worker-3 (and re-runs SpatialAudioProvider's audio device init).
        root.render(null);
        await new Promise((resolve) => setTimeout(resolve, 0));
        root.unmount();
      }
    }
    this.rootStore = null;

    this.surfaceHost?.cleanup();
    this.surfaceHost = null;

    this.device = null;
    this.outputLeftReadbackRing?.cleanup();
    this.outputLeftReadbackRing = null;
    this.outputRightReadbackRing?.cleanup();
    this.outputRightReadbackRing = null;
    this.outputStereoReadbackRing?.cleanup();
    this.outputStereoReadbackRing = null;
    this.xrFrameRequestActive = false;
    this.xrFpsCounter.reset();
    this.lastFpsLogAt = 0;
    this.lastPerfLogAt = 0;
    this.lastXrSessionRafWallAt = 0;
    this.xrSessionRafWallIntervalMetric.reset();
    this.xrAdvanceMetric.reset();
    this.xrHmdEmulationMetric.reset();
    this.xrControllerApplyMetric.reset();
    this.xrR3fAdvanceMetric.reset();
    this.xrShadowPoseMetric.reset();
    this.captureMetric.reset();
    this.readySignalMetric.reset();
    this.readbackMetric.reset();
    this.queueAgeMetric.reset();
    this.gpuReadyMetric.reset();
    this.shelfMetric.reset();
    this.mapRangeMetric.reset();
    this.layerReadyLogged = false;
    this.debugWindowEnabled = false;
    this.latestShadowPose = null;
    this.vrSystemPointer = null;
    setActiveVrSystemPointer(null);
    this.vrInputPointer = null;
    this.directOpenVrInputSource.resetInput();
    this.playspaceMover?.dispose();
    this.playspaceMover = null;
    this.vrChaperoneSetupPointer = null;
    if (this.xrDevice != null && this.openVrDrivenBeforeIwerFrameStart) {
      const d = this.xrDevice as XrDeviceBridge & {
        setBeforeFrameStartHook?: (cb: ((frame: XRFrame) => void) | null | undefined) => void;
      };
      d.setBeforeFrameStartHook?.(null);
      this.openVrDrivenBeforeIwerFrameStart = false;
    }
    this.xrDevice = null;
    this.sessionMode = "immersive-vr";
    this.alphaEnabled = false;
    this.nominalHmdDisplayHz = null;
    this.vrCompositorPointer = null;
    this.openVrOverlayPacer = null;
    this.externalXrTickRequested = false;
    this.requestExternalXrTick = null;
    this.crashOnDroppedXrRaf = false;
    this.crashOnDroppedXrRafStrict = false;
    this.onBeforeExternalControllerApply = undefined;
    this.xrSimTickMinIntervalMs = null;
    this.resetEmulatedControllerPositionSmoothing();
  }

  private resetEmulatedControllerPositionSmoothing() {
    this.emulatedControllerPosInited = { left: false, right: false };
    this.emulatedHandModeActive = { left: false, right: false };
    this.emulatedHandLastSeenAt = { left: 0, right: 0 };
    this.emulatedControllerPosLeft.set(0, 0, 0);
    this.emulatedControllerPosRight.set(0, 0, 0);
    this.emulatedControllerRawPrevLeft.set(0, 0, 0);
    this.emulatedControllerRawPrevRight.set(0, 0, 0);
    this.emulatedControllerApplyPrevWallAt = 0;
  }

  private beginEmulatedControllerDataFrame(): number {
    const now = performance.now();
    if (this.emulatedControllerApplyPrevWallAt <= 0) {
      return 1 / 90;
    }
    return Math.max(1e-3, (now - this.emulatedControllerApplyPrevWallAt) / 1000);
  }

  private endEmulatedControllerDataFrame() {
    this.emulatedControllerApplyPrevWallAt = performance.now();
  }

  async captureOverlayFrame(): Promise<StereoMappedTextureReadback | null> {
    if (this.readbackMode === "stereo") {
      return await this.captureStereoProjectionLayerFrame(
        "output",
        this.outputStereoReadbackRing,
      );
    }
    return await this.captureProjectionLayerFrame(
      "output",
      this.outputLeftReadbackRing,
      this.outputRightReadbackRing,
    );
  }

  captureShadowFrame(): WebXRShadowFrame | null {
    if (!this.running || this.frameCount <= 0) {
      return null;
    }

    const pose = this.latestShadowPose;
    if (!pose) {
      return null;
    }

    const eyeWidth = Math.max(1, Math.round(this.width / 2));
    const eyeHeight = Math.max(1, Math.round(this.height));
    this.lastLayerInfo =
      `shadow frame=${this.frameCount} eyeWidth=${eyeWidth} eyeHeight=${eyeHeight} ` +
      `output=${eyeWidth * 2}x${eyeWidth * 2}`;

    return {
      frameCount: this.frameCount,
      eyeWidth,
      eyeHeight,
      outputWidth: eyeWidth * 2,
      outputHeight: eyeWidth * 2,
      // The overlay consumes this snapshot synchronously in the same worker.
      // Keep the immutable pose arrays by reference instead of cloning eleven
      // typed arrays on every display frame.
      lookRotation: pose.lookRotation,
      viewerPosition: pose.viewerPosition,
      viewerQuaternion: pose.viewerQuaternion,
      leftEyePosition: pose.leftEyePosition,
      leftEyeQuaternion: pose.leftEyeQuaternion,
      leftEyeViewMatrix: pose.leftEyeViewMatrix,
      leftEyeProjectionMatrix: pose.leftEyeProjectionMatrix,
      rightEyePosition: pose.rightEyePosition,
      rightEyeQuaternion: pose.rightEyeQuaternion,
      rightEyeViewMatrix: pose.rightEyeViewMatrix,
      rightEyeProjectionMatrix: pose.rightEyeProjectionMatrix,
      halfFovInRadians: pose.halfFovInRadians,
      ipdMeters: pose.ipdMeters,
      ...(this.raylibDebugControllerCube &&
          this.directOpenVrInputSource.hasLeftController()
        ? {
          raylibDebugLeftControllerPosition: new Float32Array(
            this.directOpenVrInputSource.getSnapshot().controllers.left!.position,
          ),
        }
        : {}),
    };
  }

  applyDirectOpenVrShadowPose(openVrHmd: OpenVrHmdEmulationPose | null) {
    if (!openVrHmd || !this.latestShadowPose) {
      return;
    }
    const pose = this.latestShadowPose;
    const offsetHmd = this.applyDesktopViewOffsetToOpenVrHmdPose(openVrHmd);
    const directViewer = {
      position: new Float32Array(offsetHmd.position),
      quaternion: new Float32Array(offsetHmd.quaternion),
    };
    const directEyes = this.buildOpenVrDirectEyePoses(offsetHmd.matrix, pose.ipdMeters);
    if (this.desktopViewControlEnabled) {
      this.desktopDirectShadowPoseAuthoritative = true;
    }
    this.latestShadowPose = {
      ...pose,
      lookRotation: this.getOverlayLookRotationMatrixFromWorldHmd(offsetHmd.matrix),
      viewerPosition: directViewer.position,
      viewerQuaternion: directViewer.quaternion,
      leftEyePosition: directEyes.left.position,
      leftEyeQuaternion: directEyes.left.quaternion,
      leftEyeViewMatrix: directEyes.left.viewMatrix,
      rightEyePosition: directEyes.right.position,
      rightEyeQuaternion: directEyes.right.quaternion,
      rightEyeViewMatrix: directEyes.right.viewMatrix,
    };
  }

  /**
   * Forward to {@link DirectOpenVrInputSource.update}. Thin wrapper so callers
   * don't need a direct reference to the source. Allocation-free.
   */
  updateDirectOpenVrInputs(
    hmd: OpenVrHmdEmulationPose | null,
    leftController: OpenVrHmdEmulationPose | null,
    rightController: OpenVrHmdEmulationPose | null,
    leftDeviceIndex?: number,
    rightDeviceIndex?: number,
    leftRawPose?: OpenVrHmdEmulationPose | null,
    rightRawPose?: OpenVrHmdEmulationPose | null,
    leftControllerType?: string | null,
    rightControllerType?: string | null,
    predictedSecondsToPhotons?: number,
  ): void {
    this.directOpenVrInputSource.update(
      hmd,
      leftController,
      rightController,
      leftDeviceIndex,
      rightDeviceIndex,
      leftRawPose ?? null,
      rightRawPose ?? null,
      leftControllerType ?? null,
      rightControllerType ?? null,
      predictedSecondsToPhotons ?? 0,
    );
  }

  /**
   * Read-only snapshot accessor for downstream consumers. The returned
   * snapshot identity is stable across frames; its inner `Float32Array` fields
   * are shared mutating buffers. Not yet wired to r3f.
   */
  getDirectOpenVrInputs(): DirectOpenVrInputSnapshot {
    return this.directOpenVrInputSource.getSnapshot();
  }

  /** Direct access to the shared source instance for consumers that need its helpers. */
  getDirectOpenVrInputSource(): DirectOpenVrInputSource {
    return this.directOpenVrInputSource;
  }

  private remoteInputCameras:
    | { camera: THREE.PerspectiveCamera; projection: THREE.Matrix4 }[]
    | null = null;

  /** The streamed compositor output uses the headset lens, not the overlay render lens. */
  getSteamVrInputContext() {
    const context = this.getRaythreeSceneContext();
    if (!context || !this.vrSystemPointer) return null;
    if (!this.remoteInputCameras) {
      const pointer = Deno.UnsafePointer.create(BigInt(this.vrSystemPointer));
      if (!pointer) return null;
      const system = new OpenVR.IVRSystem(pointer);
      this.remoteInputCameras = [OpenVR.Eye.Eye_Left, OpenVR.Eye.Eye_Right].map((eye) => {
        const rows = system.GetProjectionMatrix(eye, .1, 1000).m;
        const projection = new THREE.Matrix4().set(
          ...rows.flat() as [
            number,
            number,
            number,
            number,
            number,
            number,
            number,
            number,
            number,
            number,
            number,
            number,
            number,
            number,
            number,
            number,
          ],
        );
        return { camera: new THREE.PerspectiveCamera(), projection };
      });
    }
    const [left, right] = this.remoteInputCameras;
    return {
      scene: context.scene,
      leftCamera: updateCompositorInputCamera(left.camera, context.leftCamera, left.projection),
      rightCamera: updateCompositorInputCamera(right.camera, context.rightCamera, right.projection),
    };
  }

  /** The live r3f scene, or null before the root has mounted. */
  getScene(): THREE.Scene | null {
    return (this.rootStore?.getState() as { scene?: THREE.Scene } | undefined)?.scene ?? null;
  }

  getRaythreeSceneContext(): {
    renderGripOffsets: Partial<Record<"left" | "right", Float32Array>>;
    scene: THREE.Scene;
    leftCamera: THREE.Camera;
    rightCamera: THREE.Camera;
  } | null {
    if (
      this.renderer?.xr instanceof XrPoseOnlyManager &&
      !this.renderer.xr.hasCompleteStereoPose()
    ) {
      return null;
    }
    const state = this.rootStore?.getState() as { scene?: THREE.Scene } | undefined;
    const scene = state?.scene ?? null;
    const xrCamera = this.renderer?.xr?.getCamera?.() as
      | (THREE.Camera & { cameras?: THREE.Camera[] })
      | null
      | undefined;
    const leftCamera = xrCamera?.cameras?.[0] ?? null;
    const rightCamera = xrCamera?.cameras?.[1] ?? null;
    if (!scene || !leftCamera || !rightCamera) {
      return null;
    }
    return {
      renderGripOffsets: this.renderGripOffsets,
      scene,
      leftCamera,
      rightCamera,
    };
  }

  private async captureStereoProjectionLayerFrame(
    label: string,
    stereoReadbackRing: StereoTextureReadbackRing | null,
  ): Promise<StereoMappedTextureReadback | null> {
    const captureStartedAt = performance.now();
    const device = this.device;
    if (!device) {
      this.lastLayerInfo = `${label} capture skipped: no GPU device`;
      return null;
    }

    const layer = getProjectionLayer(this.session, "color");

    const captureFormat = layer?.format ?? this.overlayUploadFormat;
    if (!layer?.colorTexture || !layer.textureWidth || !layer.textureHeight) {
      this.lastLayerInfo = `${label} ` +
        describeProjectionLayer(this.session, this.overlayUploadFormat);
      return null;
    }

    this.lastLayerInfo =
      `${label} frame=${this.frameCount} eyeWidth=${layer.textureWidth} eyeHeight=${layer.textureHeight} ` +
      `format=${captureFormat} colorFormat=${layer.colorFormat ?? "unknown"} layers=2`;

    const stereoReadback = await (stereoReadbackRing?.capture(
      layer.colorTexture,
      layer.textureWidth,
      layer.textureHeight,
      captureFormat,
      this.queueDebugMode === "sync",
    ) ?? Promise.resolve(null));

    if (!stereoReadback) {
      this.maybeLogPerf();
      return null;
    }

    this.readySignalMetric.record(stereoReadback.left.readySignalWaitMs);
    this.readbackMetric.record(stereoReadback.left.readbackWaitMs);
    this.queueAgeMetric.record(stereoReadback.left.queueAgeMs);
    this.gpuReadyMetric.record(stereoReadback.left.gpuReadyMs);
    this.shelfMetric.record(stereoReadback.left.shelfMs);
    this.mapRangeMetric.record(stereoReadback.left.mapRangeMs);
    this.captureMetric.record(performance.now() - captureStartedAt);
    this.maybeLogPerf();

    return {
      left: stereoReadback.left,
      right: stereoReadback.right,
      lookRotation: this.getOverlayLookRotationMatrix(),
      halfFovInRadians: this.latestShadowPose?.halfFovInRadians ?? ((112 / 2) * (Math.PI / 180)),
      outputWidth: layer.textureWidth * 2,
      outputHeight: layer.textureWidth * 2,
      unmap: stereoReadback.unmap,
      destroy: stereoReadback.destroy,
    };
  }

  private async captureProjectionLayerFrame(
    label: string,
    leftReadbackRing: TextureReadbackRing | null,
    rightReadbackRing: TextureReadbackRing | null,
  ): Promise<StereoMappedTextureReadback | null> {
    const captureStartedAt = performance.now();
    const device = this.device;
    if (!device) {
      this.lastLayerInfo = `${label} capture skipped: no GPU device`;
      return null;
    }

    const layer = getProjectionLayer(this.session, "color");

    const captureFormat = layer?.format ?? this.overlayUploadFormat;
    if (!layer?.colorTexture || !layer.textureWidth || !layer.textureHeight) {
      this.lastLayerInfo = `${label} ` +
        describeProjectionLayer(this.session, this.overlayUploadFormat);
      return null;
    }

    this.lastLayerInfo =
      `${label} frame=${this.frameCount} eyeWidth=${layer.textureWidth} eyeHeight=${layer.textureHeight} ` +
      `format=${captureFormat} colorFormat=${layer.colorFormat ?? "unknown"} layers=2`;

    let leftReadback: MappedTextureReadback | null;
    let rightReadback: MappedTextureReadback | null;
    if (this.captureMode === "parallel") {
      // Fire both submits back-to-back, then wait for both in parallel.
      const leftCapturePromise = leftReadbackRing?.capture(
        layer.colorTexture,
        layer.textureWidth,
        layer.textureHeight,
        0,
        captureFormat,
      ) ?? Promise.resolve(null);
      const rightCapturePromise = rightReadbackRing?.capture(
        layer.colorTexture,
        layer.textureWidth,
        layer.textureHeight,
        1,
        captureFormat,
      ) ?? Promise.resolve(null);
      [leftReadback, rightReadback] = await Promise.all([
        leftCapturePromise,
        rightCapturePromise,
      ]);
    } else {
      leftReadback = await (leftReadbackRing?.capture(
        layer.colorTexture,
        layer.textureWidth,
        layer.textureHeight,
        0,
        captureFormat,
      ) ?? Promise.resolve(null));
      rightReadback = await (rightReadbackRing?.capture(
        layer.colorTexture,
        layer.textureWidth,
        layer.textureHeight,
        1,
        captureFormat,
      ) ?? Promise.resolve(null));
    }

    if (!leftReadback || !rightReadback) {
      leftReadback?.destroy();
      rightReadback?.destroy();
      this.maybeLogPerf();
      return null;
    }

    this.readySignalMetric.record(
      Math.max(leftReadback.readySignalWaitMs, rightReadback.readySignalWaitMs),
    );
    this.readbackMetric.record(
      Math.max(leftReadback.readbackWaitMs, rightReadback.readbackWaitMs),
    );
    this.queueAgeMetric.record(Math.max(leftReadback.queueAgeMs, rightReadback.queueAgeMs));
    this.gpuReadyMetric.record(Math.max(leftReadback.gpuReadyMs, rightReadback.gpuReadyMs));
    this.shelfMetric.record(Math.max(leftReadback.shelfMs, rightReadback.shelfMs));
    this.mapRangeMetric.record(Math.max(leftReadback.mapRangeMs, rightReadback.mapRangeMs));
    this.captureMetric.record(performance.now() - captureStartedAt);
    this.maybeLogPerf();
    const release = () => {
      leftReadback.destroy();
      rightReadback.destroy();
    };

    return {
      left: leftReadback,
      right: rightReadback,
      lookRotation: this.getOverlayLookRotationMatrix(),
      halfFovInRadians: this.latestShadowPose?.halfFovInRadians ?? ((112 / 2) * (Math.PI / 180)),
      outputWidth: layer.textureWidth * 2,
      outputHeight: layer.textureWidth * 2,
      unmap: release,
      destroy: release,
    };
  }

  private startManualXrFrameLoop(
    rootStore: {
      getState: () => unknown;
    },
    device: GPUDevice | null,
  ) {
    if (!this.session || this.xrFrameRequestActive) {
      return;
    }

    this.xrFrameRequestActive = true;
    let tick: (time: number, frame: XRFrame) => void;
    const requestNextTick = (delayMs = 0) => {
      if (!this.running || !this.session) {
        this.xrFrameRequestActive = false;
        return;
      }
      if (delayMs <= 0) {
        this.session.requestAnimationFrame(tick);
        return;
      }
      this.xrSimTickDelayTimeout = setTimeout(() => {
        this.xrSimTickDelayTimeout = null;
        this.session?.requestAnimationFrame(tick);
      }, delayMs);
    };
    this.requestExternalXrTick = () => {
      if (!this.running || !this.session || this.externalXrTickRequested) {
        return;
      }
      this.externalXrTickRequested = true;
      this.session.requestAnimationFrame(tick);
    };
    tick = (time: number, frame: XRFrame) => {
      const tickT0 = performance.now();
      this.externalXrTickRequested = false;
      if (!this.running || !this.session) {
        this.xrFrameRequestActive = false;
        return;
      }

      // OpenVR pacing + IVRInput: when IWER exposes `setBeforeFrameStartHook`, they run in
      // `applyOpenVrTrackingBeforeIwerOnFrameStart` **before** `XRTrackedInput.onFrameStart`
      // (see iwer `XRSession.ts`). Otherwise keep the legacy path here (older iwer build).
      if (!this.openVrDrivenBeforeIwerFrameStart) {
        this.openVrOverlayPacer?.paceToDisplayAndRefreshPoses();
        this.openVrOverlayPacer?.maybeLogFps();
        this.onBeforeExternalControllerApply?.();
        const tHmd = performance.now();
        this.updateEmulatedHeadsetFromOpenVr();
        this.xrHmdEmulationMetric.record(performance.now() - tHmd);
        this.directOpenVrInputSource.updateActionState();
        syncInputFocusOverlays();
        const tCtrl = performance.now();
        this.applyExternalControllerData();
        this.xrControllerApplyMetric.record(performance.now() - tCtrl);
        this.updatePlayspaceMover();
        this.syncIwerEmulatedPosesToSpaces();
      }

      const wallNow = performance.now();
      const nom = this.nominalHmdDisplayHz;
      const expectedMs = nom != null && nom > 0 && Number.isFinite(nom) ? 1000 / nom : 1000 / 90;
      const rafIntervalMs = this.lastXrSessionRafWallAt > 0
        ? wallNow - this.lastXrSessionRafWallAt
        : 0;
      if (rafIntervalMs > 0 && this.frameCount >= WEBXR_CRASH_ON_DROP_WARMUP_FRAMES) {
        if (this.crashOnDroppedXrRafStrict) {
          const limitMs = expectedMs * this.xrRafStrictIntervalMult;
          if (rafIntervalMs > limitMs) {
            throw new Error(
              `[webxrhost] XR rAF strict: interval ${rafIntervalMs.toFixed(2)}ms > ${
                limitMs.toFixed(2)
              }ms ` +
                `(${this.xrRafStrictIntervalMult.toFixed(3)}× nominal ${
                  expectedMs.toFixed(2)
                }ms; ` +
                `~${(1000 / rafIntervalMs).toFixed(1)} Hz effective vs ${
                  nom != null && nom > 0 && Number.isFinite(nom) ? `${nom.toFixed(0)}` : "90"
                } Hz nominal)`,
            );
          }
        }
        if (this.crashOnDroppedXrRaf) {
          const limitMs = expectedMs * 1.85;
          if (rafIntervalMs > limitMs) {
            throw new Error(
              `[webxrhost] XR rAF wall gap ${rafIntervalMs.toFixed(2)}ms > ${
                limitMs.toFixed(1)
              }ms ` +
                `(~${(1000 / rafIntervalMs).toFixed(1)} Hz effective vs nominal ${
                  nom?.toFixed(0) ?? "90"
                } Hz)`,
            );
          }
        }
      }
      if (rafIntervalMs > 0 && this.frameCount >= WEBXR_CRASH_ON_DROP_WARMUP_FRAMES) {
        this.xrRafMaxIntervalMs = Math.max(this.xrRafMaxIntervalMs, rafIntervalMs);
        if (rafIntervalMs > expectedMs * 1.25) {
          this.xrRafSlowFrameCount++;
        }
        if (
          this.logSlowXrFrames &&
          rafIntervalMs > expectedMs * 1.3 &&
          wallNow - this.lastSlowXrFrameLogAt >= 400
        ) {
          this.lastSlowXrFrameLogAt = wallNow;
          LogChannel.log(
            "webxrv2",
            `[webxrhost] slow XR rAF interval ${rafIntervalMs.toFixed(1)}ms (nominal ${
              expectedMs.toFixed(2)
            }ms; ~${(1000 / rafIntervalMs).toFixed(0)} Hz effective) frameCount=${this.frameCount}`,
          );
        }
      }
      if (this.lastXrSessionRafWallAt > 0) {
        this.xrSessionRafWallIntervalMetric.record(rafIntervalMs);
      }
      this.lastXrSessionRafWallAt = wallNow;
      this.lastXrCallbackAt = wallNow;
      const advanceStartedAt = wallNow;
      // R3F v10's scheduler-based advance() doesn't forward the XRFrame to
      // useFrame callbacks; stash it on the bridge so our useFrame shim can
      // inject it as the third arg downstream.
      currentXRFrame.value = frame;
      (this.renderer as XrPoseOnlyRenderer | null)?.xr?.updateFromFrame?.(frame);
      const t2 = performance.now();
      try {
        advance(this.getAdvanceTimestamp(time));
      } finally {
        currentXRFrame.value = undefined;
      }
      const r3fAdvanceMs = performance.now() - t2;
      this.xrR3fAdvanceMetric.record(r3fAdvanceMs);
      if (this.frameCount >= 5 && this.lastXrSessionRafWallAt > 0) {
        const nominalHz = this.nominalHmdDisplayHz != null &&
            Number.isFinite(this.nominalHmdDisplayHz) &&
            this.nominalHmdDisplayHz > 0
          ? this.nominalHmdDisplayHz
          : 90;
        this.frameDropRecorder.recordFrame(
          this.frameCount,
          rafIntervalMs,
          r3fAdvanceMs,
          1000 / nominalHz,
        );
      }
      const t3 = performance.now();
      this.captureShadowPoseFromRenderer();
      this.xrShadowPoseMetric.record(performance.now() - t3);
      this.frameCount++;
      this.xrFpsCounter.mark(this.lastXrCallbackAt);
      this.xrAdvanceMetric.record(performance.now() - advanceStartedAt);
      if (this.frameLogsEnabled && this.lastXrCallbackAt - this.lastFpsLogAt >= 1000) {
        this.lastFpsLogAt = this.lastXrCallbackAt;
        {
          const measured = this.xrFpsCounter.getFps();
          const nom = this.nominalHmdDisplayHz;
          const tail = nom != null && Number.isFinite(nom)
            ? ` measured vs OpenVR ${nom.toFixed(0)} Hz nominal`
            : "";
          LogChannel.log("fps", `[webxrhost] xr=${measured.toFixed(1)}${tail}`);
        }
      }
      this.maybeLogPerf();

      if (!this.layerReadyLogged && this.frameCount >= 1) {
        this.lastLayerInfo = describeProjectionLayer(
          this.session,
          this.overlayUploadFormat,
        );
        this.layerReadyLogged = true;
        LogChannel.log(
          "webxrv2",
          `[webxrhost] frame source ready ${this.lastLayerInfo}`,
        );
      }

      if (device && !this.inspected && !this.inspectionPending && this.frameCount >= 3) {
        this.inspectionPending = true;
        void this.inspectProjectionLayer(device).finally(() => {
          this.inspectionPending = false;
        });
      }

      const minInterval = this.xrSimTickMinIntervalMs;
      if (this.useExternalPacerTiming) {
        // Stepped by `stepExternalFrame`, which re-requests this tick each Raylib frame.
      } else if (minInterval == null) {
        requestNextTick();
      } else {
        const wait = Math.max(0, minInterval - (performance.now() - tickT0));
        requestNextTick(wait);
      }
    };

    if (!this.useExternalPacerTiming) {
      requestNextTick();
    }
  }

  /**
   * External-pacer mode: runs one IWER device frame, and with it one r3f advance, right now.
   * The Raylib/OpenVR frame loop calls this once per frame after pacing and refreshing poses,
   * before capturing the scene, so every rendered frame shows a scene advanced exactly once
   * with that frame's poses. `vsyncFrameIndex` makes the r3f clock follow display frames,
   * skips included; without it the clock steps one nominal period.
   */
  stepExternalFrame(vsyncFrameIndex?: bigint): void {
    if (!this.useExternalPacerTiming || !this.running || !this.session) {
      return;
    }
    const nom = this.nominalHmdDisplayHz;
    const periodMs = nom != null && nom > 0 && Number.isFinite(nom) ? 1000 / nom : 1000 / 90;
    if (vsyncFrameIndex != null && vsyncFrameIndex > 0n) {
      if (this.externalFrameIndexBase == null) {
        this.externalFrameIndexBase = vsyncFrameIndex;
        this.externalFrameTimeBase = performance.now();
      }
      const t = this.externalFrameTimeBase +
        Number(vsyncFrameIndex - this.externalFrameIndexBase) * periodMs;
      // The index can repeat when a pace fails; r3f time must still move forward.
      this.externalFrameTime = Math.max(t, this.externalFrameTime + 0.001);
    } else {
      this.externalFrameTime = this.externalFrameTime > 0
        ? this.externalFrameTime + periodMs
        : performance.now();
      this.externalFrameIndexBase = null;
    }
    this.requestExternalXrTick?.();
    runManualAnimationFrame(performance.now());
  }

  private getAdvanceTimestamp(time: number): number {
    return this.useExternalPacerTiming && this.externalFrameTime > 0
      ? this.externalFrameTime
      : time;
  }

  private async inspectProjectionLayer(device: GPUDevice) {
    const layer = getProjectionLayer(this.session, "color");

    if (!layer?.colorTexture || !layer.textureWidth || !layer.textureHeight) {
      this.lastError = new Error(
        "XR projection layer was not available for inspection",
      );
      return;
    }

    const report = await inspectTextureForNonBlackPixels(
      device,
      layer.colorTexture,
      layer.textureWidth,
      layer.textureHeight,
      0,
    );

    this.lastInspection = report;
    this.inspected = true;
    LogChannel.log(
      "webxrv2",
      `[webxrhost] inspected frame nonZero=${report.nonZeroSamples}/${report.sampleCount} ` +
        `avgLuma=${
          report.avgLuma.toFixed(2)
        } max=${report.maxChannel} nonBlack=${report.isNonBlack}`,
    );
  }

  private maybeLogPerf() {
    if (!this.frameLogsEnabled) {
      return;
    }
    const now = performance.now();
    if (now - this.lastPerfLogAt < 1000) {
      return;
    }

    this.lastPerfLogAt = now;
    const rafWallSample = this.xrSessionRafWallIntervalMetric.flush();
    const advanceSample = this.xrAdvanceMetric.flush();
    const hmdSample = this.xrHmdEmulationMetric.flush();
    const controllerSample = this.xrControllerApplyMetric.flush();
    const r3fSample = this.xrR3fAdvanceMetric.flush();
    const poseSample = this.xrShadowPoseMetric.flush();
    const readySignalSample = this.readySignalMetric.flush();
    const readbackSample = this.readbackMetric.flush();
    const queueAgeSample = this.queueAgeMetric.flush();
    const gpuReadySample = this.gpuReadyMetric.flush();
    const shelfSample = this.shelfMetric.flush();
    const mapRangeSample = this.mapRangeMetric.flush();
    const captureSample = this.captureMetric.flush();
    if (
      !rafWallSample && !advanceSample && !hmdSample && !controllerSample && !r3fSample &&
      !poseSample &&
      !readySignalSample && !readbackSample &&
      !queueAgeSample && !gpuReadySample && !shelfSample &&
      !mapRangeSample && !captureSample
    ) {
      return;
    }

    const parts: string[] = [];
    if (rafWallSample) {
      const implied = 1000 / rafWallSample.avgMs;
      parts.push(
        `session-raf=${rafWallSample.avgMs.toFixed(2)}ms avg ` +
          `${rafWallSample.maxMs.toFixed(2)}ms max (~${implied.toFixed(0)}Hz)`,
      );
    }
    if (advanceSample) {
      parts.push(
        `advance=${advanceSample.avgMs.toFixed(2)}ms avg ${advanceSample.maxMs.toFixed(2)}ms max`,
      );
    }
    if (hmdSample) {
      parts.push(
        `hmd=${hmdSample.avgMs.toFixed(2)}ms avg ${hmdSample.maxMs.toFixed(2)}ms max`,
      );
    }
    if (controllerSample) {
      parts.push(
        `ctrl=${controllerSample.avgMs.toFixed(2)}ms avg ${
          controllerSample.maxMs.toFixed(2)
        }ms max`,
      );
    }
    if (r3fSample) {
      parts.push(
        `r3f=${r3fSample.avgMs.toFixed(2)}ms avg ${r3fSample.maxMs.toFixed(2)}ms max`,
      );
    }
    if (poseSample) {
      parts.push(
        `pose=${poseSample.avgMs.toFixed(2)}ms avg ${poseSample.maxMs.toFixed(2)}ms max`,
      );
    }
    if (readySignalSample) {
      parts.push(
        `ready=${readySignalSample.avgMs.toFixed(2)}ms avg ${
          readySignalSample.maxMs.toFixed(2)
        }ms max`,
      );
    }
    if (readbackSample) {
      parts.push(
        `readback=${readbackSample.avgMs.toFixed(2)}ms avg ${
          readbackSample.maxMs.toFixed(2)
        }ms max`,
      );
    }
    if (queueAgeSample) {
      parts.push(
        `queue=${queueAgeSample.avgMs.toFixed(2)}ms avg ${queueAgeSample.maxMs.toFixed(2)}ms max`,
      );
    }
    if (gpuReadySample) {
      parts.push(
        `gpuReady=${gpuReadySample.avgMs.toFixed(2)}ms avg ${
          gpuReadySample.maxMs.toFixed(2)
        }ms max`,
      );
    }
    if (shelfSample) {
      parts.push(
        `shelf=${shelfSample.avgMs.toFixed(2)}ms avg ${shelfSample.maxMs.toFixed(2)}ms max`,
      );
    }
    if (mapRangeSample) {
      parts.push(
        `mapRange=${mapRangeSample.avgMs.toFixed(2)}ms avg ${
          mapRangeSample.maxMs.toFixed(2)
        }ms max`,
      );
    }
    if (captureSample) {
      parts.push(
        `capture=${captureSample.avgMs.toFixed(2)}ms avg ${captureSample.maxMs.toFixed(2)}ms max`,
      );
    }
    LogChannel.log("perf", `[webxrhost] ${parts.join(" | ")}`);
  }

  private async enterXrWhenReady(
    store: { enterAR: () => Promise<XRSession>; enterVR: () => Promise<XRSession> },
    sessionMode: SupportedSessionMode,
  ) {
    const deadline = performance.now() + XR_CONNECT_TIMEOUT_MS;
    let attempts = 0;
    let lastError: Error | null = null;

    while (performance.now() < deadline) {
      try {
        return await (sessionMode === "immersive-ar" ? store.enterAR() : store.enterVR());
      } catch (error) {
        if (!isXrConnectionRace(error)) {
          throw error;
        }
        lastError = error instanceof Error ? error : new Error(String(error));
        attempts++;
        await wait(XR_CONNECT_RETRY_MS);
      }
    }

    if (attempts > 0) {
      LogChannel.log(
        "webxrv2",
        `[webxrhost] XR connection retry timed out after ${attempts} attempts`,
      );
    }
    throw lastError ?? new Error("Timed out waiting for XR store to connect");
  }

  private syncIwerEmulatedPosesToSpaces() {
    if (!this.xrDevice) {
      return;
    }
    const dev = this.xrDevice as unknown as { syncEmulatedDevicePosesToSpaces?: () => void };
    // Must call as `dev.method()` so `this` inside IWER stays the XRDevice (extracting
    // the function and doing `fn()` breaks `this[P_DEVICE]` and throws).
    dev.syncEmulatedDevicePosesToSpaces?.();
  }

  /**
   * IWER `XRSession.onDeviceFrame`: runs after `XRFrame` is created, **before**
   * `device.onFrameStart` → `XRTrackedInput.updateTargetRaySpace` (see iwer source).
   * Mirrors Aardvark `runFrame`: `updateOpenVrPoses` then `doInputWork` before any use of poses.
   */
  private applyOpenVrTrackingBeforeIwerOnFrameStart(_frame: XRFrame): void {
    if (!this.session) {
      return;
    }
    this.openVrOverlayPacer?.paceToDisplayAndRefreshPoses();
    this.openVrOverlayPacer?.maybeLogFps();
    this.onBeforeExternalControllerApply?.();
    const tHmd = performance.now();
    this.updateEmulatedHeadsetFromOpenVr();
    this.xrHmdEmulationMetric.record(performance.now() - tHmd);
    this.directOpenVrInputSource.updateActionState();
    syncInputFocusOverlays();
    const tCtrl = performance.now();
    this.applyExternalControllerData();
    this.xrControllerApplyMetric.record(performance.now() - tCtrl);
    this.updatePlayspaceMover();
    this.syncIwerEmulatedPosesToSpaces();
  }

  private updatePlayspaceMover(): void {
    let mover = this.playspaceMover;
    if (!mover && this.vrChaperoneSetupPointer != null) {
      // Attached before the chaperone loaded: no zero pose to anchor at yet. Anchoring later is
      // seamless, since until a drag PetPlay's frame equals Standing.
      const now = performance.now();
      if (now >= this.playspaceMoverRetryAt) {
        this.playspaceMoverRetryAt = now + 2000;
        mover = this.playspaceMover = PlayspaceMover.tryCreate(this.vrChaperoneSetupPointer, true);
      }
    }
    if (!mover) return;
    const left = this.directOpenVrInputSource.getSnapshot().controllers.left;
    mover.update(this.directOpenVrInputSource.isSpaceDragHeld(), left?.position ?? null);
  }

  getPlayspaceStatus(): { available: boolean; dragging: boolean } {
    return {
      available: this.playspaceMover != null,
      dragging: this.playspaceMover?.dragging ?? false,
    };
  }

  private updateEmulatedHeadsetFromOpenVr() {
    if (!this.xrDevice) {
      return;
    }

    const hmdPose = this.getCurrentOpenVrHmdPose();
    if (!hmdPose) {
      return;
    }

    const hmdPosition = this.applyDesktopViewOffsetToPosition(hmdPose.position);
    this.xrDevice.position?.set?.(hmdPosition[0], hmdPosition[1], hmdPosition[2]);
    this.xrDevice.quaternion?.set?.(
      hmdPose.quaternion[0],
      hmdPose.quaternion[1],
      hmdPose.quaternion[2],
      hmdPose.quaternion[3],
    );
  }

  private getCurrentOpenVrHmdPose(): {
    matrix: Float32Array;
    position: ArrayLike<number>;
    quaternion: ArrayLike<number>;
  } | null {
    if (this.disableOpenVrHmdPose) {
      return this.directOpenVrInputSource.getSnapshot().hmd;
    }
    if (this.openVrOverlayPacer) {
      return this.openVrOverlayPacer.getCachedHmdEmulation();
    }
    if (!this.vrSystemPointer) {
      return null;
    }

    const systemPointer = Deno.UnsafePointer.create(
      typeof this.vrSystemPointer === "bigint"
        ? this.vrSystemPointer
        : BigInt(this.vrSystemPointer),
    );
    if (!systemPointer) {
      return null;
    }

    const vrSystem = new OpenVR.IVRSystem(systemPointer);
    const poseArrayBuffer = new ArrayBuffer(
      OpenVR.TrackedDevicePoseStruct.byteSize * OpenVR.k_unMaxTrackedDeviceCount,
    );
    const posePtr = Deno.UnsafePointer.of(poseArrayBuffer) as Deno.PointerValue<
      OpenVR.TrackedDevicePose
    >;
    const readRaw = playspaceFrame.active;
    vrSystem.GetDeviceToAbsoluteTrackingPose(
      playspaceFrame.universe,
      0.0,
      posePtr,
      OpenVR.k_unMaxTrackedDeviceCount,
    );
    const poseView = new DataView(
      poseArrayBuffer,
      OpenVR.k_unTrackedDeviceIndex_Hmd * OpenVR.TrackedDevicePoseStruct.byteSize,
      OpenVR.TrackedDevicePoseStruct.byteSize,
    );
    const hmdPose = OpenVR.TrackedDevicePoseStruct.read(
      poseView,
    ) as unknown as OpenVR.TrackedDevicePose;
    if (!hmdPose.bPoseIsValid) {
      return null;
    }

    const m = hmdPose.mDeviceToAbsoluteTracking.m as number[][];
    if (readRaw) playspaceFrame.poseRowsFromRaw(m);
    return {
      matrix: new Float32Array([
        m[0][0],
        m[1][0],
        m[2][0],
        0,
        m[0][1],
        m[1][1],
        m[2][1],
        0,
        m[0][2],
        m[1][2],
        m[2][2],
        0,
        m[0][3],
        m[1][3],
        m[2][3],
        1,
      ]),
      position: [m[0][3], m[1][3], m[2][3]],
      quaternion: this.matrix3x4ToQuaternion(m),
    };
  }

  private applyDesktopViewOffsetToOpenVrHmdPose(
    hmdPose: {
      matrix: Float32Array;
      position: ArrayLike<number>;
      quaternion: ArrayLike<number>;
    },
  ): {
    matrix: Float32Array;
    position: [number, number, number];
    quaternion: [number, number, number, number];
  } {
    if (this.isDesktopViewOffsetZero()) {
      return {
        matrix: hmdPose.matrix,
        position: [
          Number(hmdPose.position[0] ?? 0),
          Number(hmdPose.position[1] ?? 0),
          Number(hmdPose.position[2] ?? 0),
        ],
        quaternion: [
          Number(hmdPose.quaternion[0] ?? 0),
          Number(hmdPose.quaternion[1] ?? 0),
          Number(hmdPose.quaternion[2] ?? 0),
          Number(hmdPose.quaternion[3] ?? 1),
        ],
      };
    }
    const matrix = new Float32Array(hmdPose.matrix);
    matrix[12] += this.desktopViewOffset[0];
    matrix[13] += this.desktopViewOffset[1];
    matrix[14] += this.desktopViewOffset[2];
    return {
      matrix,
      position: this.applyDesktopViewOffsetToPosition(hmdPose.position),
      quaternion: [
        Number(hmdPose.quaternion[0] ?? 0),
        Number(hmdPose.quaternion[1] ?? 0),
        Number(hmdPose.quaternion[2] ?? 0),
        Number(hmdPose.quaternion[3] ?? 1),
      ],
    };
  }

  private applyDesktopViewOffsetToPosition(
    position: ArrayLike<number>,
  ): [number, number, number] {
    return [
      Number(position[0] ?? 0) + this.desktopViewOffset[0],
      Number(position[1] ?? 0) + this.desktopViewOffset[1],
      Number(position[2] ?? 0) + this.desktopViewOffset[2],
    ];
  }

  private isDesktopViewOffsetZero(): boolean {
    return this.desktopViewOffset[0] === 0 &&
      this.desktopViewOffset[1] === 0 &&
      this.desktopViewOffset[2] === 0;
  }

  private captureShadowPoseFromRenderer() {
    if (
      this.desktopViewControlEnabled &&
      this.desktopDirectShadowPoseAuthoritative &&
      this.latestShadowPose != null
    ) {
      return;
    }

    if (
      this.renderer?.xr instanceof XrPoseOnlyManager &&
      !this.renderer.xr.hasCompleteStereoPose()
    ) {
      return;
    }

    const xrCamera = this.renderer?.xr?.getCamera?.() as
      | (THREE.Camera & { cameras?: THREE.PerspectiveCamera[] })
      | null
      | undefined;
    const leftCamera = xrCamera?.cameras?.[0] ?? null;
    const rightCamera = xrCamera?.cameras?.[1] ?? null;
    if (!xrCamera || !leftCamera || !rightCamera) {
      this.latestShadowPose = null;
      return;
    }

    const viewer = this.objectWorldTransformToPose(xrCamera);
    let left = this.objectWorldTransformToPose(leftCamera);
    let right = this.objectWorldTransformToPose(rightCamera);
    const ipdMeters = Math.hypot(
      right.position[0] - left.position[0],
      right.position[1] - left.position[1],
      right.position[2] - left.position[2],
    );
    let effectiveIpdMeters = ipdMeters;
    const openVrHmdRaw = this.openVrOverlayPacer?.getCachedHmdEmulation() ?? null;
    const openVrHmd = openVrHmdRaw
      ? this.applyDesktopViewOffsetToOpenVrHmdPose(openVrHmdRaw)
      : null;
    const directViewer = openVrHmd
      ? {
        position: new Float32Array(openVrHmd.position),
        quaternion: new Float32Array(openVrHmd.quaternion),
      }
      : viewer;
    if (openVrHmd) {
      const directEyes = this.buildOpenVrDirectEyePoses(
        openVrHmd.matrix,
        ipdMeters,
      );
      effectiveIpdMeters = this.getEffectiveIpdMeters(ipdMeters);
      left = directEyes.left;
      right = directEyes.right;
      if (!this.directRaylibOpenVrHmdPoseLogged) {
        this.directRaylibOpenVrHmdPoseLogged = true;
        LogChannel.log(
          "webxrv2",
          "[webxrhost] Raylib shadow camera uses direct OpenVR HMD pose",
        );
      }
    }

    this.latestShadowPose = {
      lookRotation: openVrHmd
        ? this.getOverlayLookRotationMatrixFromWorldHmd(openVrHmd.matrix)
        : this.getOverlayLookRotationMatrixFromQuaternion(directViewer.quaternion),
      viewerPosition: directViewer.position,
      viewerQuaternion: directViewer.quaternion,
      leftEyePosition: left.position,
      leftEyeQuaternion: left.quaternion,
      leftEyeViewMatrix: left.viewMatrix ??
        new Float32Array(new THREE.Matrix4().copy(leftCamera.matrixWorld).invert().elements),
      leftEyeProjectionMatrix: new Float32Array(leftCamera.projectionMatrix.elements),
      rightEyePosition: right.position,
      rightEyeQuaternion: right.quaternion,
      rightEyeViewMatrix: right.viewMatrix ??
        new Float32Array(new THREE.Matrix4().copy(rightCamera.matrixWorld).invert().elements),
      rightEyeProjectionMatrix: new Float32Array(rightCamera.projectionMatrix.elements),
      halfFovInRadians: this.projectionMatrixToHalfFovInRadians(
        leftCamera.projectionMatrix.elements,
      ),
      ipdMeters: effectiveIpdMeters,
    };
  }

  /**
   * Real head-to-eye transforms reported by OpenVR, when available.
   *
   * The emulated device only supplies a nominal IPD (IWER defaults to 63mm),
   * which is not the headset's actual eye separation. Rendering with the wrong
   * separation bakes the wrong stereo disparity into the panorama, so the WebXR
   * content reads at a different depth than the flat OpenVR overlays it is
   * supposed to line up with — and the discrepancy grows with distance.
   */
  private openVrHeadFromEye: { left: THREE.Matrix4; right: THREE.Matrix4 } | null = null;

  /** @param eye row-major 3x4 head-to-eye transforms straight from `GetEyeToHeadTransform`. */
  setOpenVrEyeToHeadTransforms(
    left: { m: number[][] } | null,
    right: { m: number[][] } | null,
  ): boolean {
    const toMatrix = (t: { m: number[][] } | null) => {
      if (t?.m == null) return null;
      const m = t.m;
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 4; c++) {
          if (!Number.isFinite(m[r]?.[c])) return null;
        }
      }
      return new THREE.Matrix4().set(
        m[0][0],
        m[0][1],
        m[0][2],
        m[0][3],
        m[1][0],
        m[1][1],
        m[1][2],
        m[1][3],
        m[2][0],
        m[2][1],
        m[2][2],
        m[2][3],
        0,
        0,
        0,
        1,
      );
    };
    const l = toMatrix(left);
    const r = toMatrix(right);
    if (l == null || r == null) return false;
    this.openVrHeadFromEye = { left: l, right: r };
    this.applyEmulatedIpdFromHeadset();
    return true;
  }

  /**
   * Keep the emulated device's IPD in step with the real headset.
   *
   * The direct OpenVR eye poses above already drive the native render, but the
   * emulated device still feeds anything reading WebXR views directly, and its
   * nominal IPD is what `ipdMeters` is derived from. Any headset is supported:
   * the value always comes from the runtime, never a hardcoded default.
   */
  private applyEmulatedIpdFromHeadset(): void {
    const device = this.xrDevice as { ipd?: number } | null | undefined;
    if (device == null || this.openVrHeadFromEye == null) return;
    const ipd = this.getEffectiveIpdMeters(Number.NaN);
    if (!Number.isFinite(ipd) || ipd <= 0) return;
    if (typeof device.ipd === "number" && Math.abs(device.ipd - ipd) < 1e-6) return;
    device.ipd = ipd;
    LogChannel.log(
      "webxrv2",
      `[webxrhost] emulated device IPD set from headset: ${(ipd * 1000).toFixed(1)}mm`,
    );
  }

  private readonly scratchIpdLeft = new THREE.Vector3();
  private readonly scratchIpdRight = new THREE.Vector3();
  private readonly scratchWorldFromHmd = new THREE.Matrix4();
  private readonly scratchHeadFromLeft = new THREE.Matrix4();
  private readonly scratchHeadFromRight = new THREE.Matrix4();
  private readonly scratchEyeWorld = new THREE.Matrix4();
  private readonly scratchPosePos = new THREE.Vector3();
  private readonly scratchPoseQuat = new THREE.Quaternion();
  private readonly scratchPoseScale = new THREE.Vector3();
  private readonly scratchPoseInv = new THREE.Matrix4();

  /** Eye separation actually being rendered with, in metres. */
  getEffectiveIpdMeters(fallbackIpdMeters: number): number {
    const eyes = this.openVrHeadFromEye;
    if (eyes == null) return fallbackIpdMeters;
    this.scratchIpdLeft.setFromMatrixPosition(eyes.left);
    this.scratchIpdRight.setFromMatrixPosition(eyes.right);
    return this.scratchIpdLeft.distanceTo(this.scratchIpdRight);
  }

  private buildOpenVrDirectEyePoses(worldFromHmdValues: Float32Array, ipdMeters: number) {
    this.scratchWorldFromHmd.fromArray(worldFromHmdValues as unknown as number[]);
    const eyes = this.openVrHeadFromEye;
    // Prefer the headset's own eye transforms: they carry the true separation
    // and any vertical/depth offset or display cant, which a symmetric
    // ±ipd/2 translation cannot represent.
    const headFromLeft = eyes?.left ??
      this.scratchHeadFromLeft.makeTranslation(-ipdMeters * 0.5, 0, 0);
    const headFromRight = eyes?.right ??
      this.scratchHeadFromRight.makeTranslation(ipdMeters * 0.5, 0, 0);
    const left = this.matrixWorldToPose(
      this.scratchEyeWorld.copy(this.scratchWorldFromHmd).multiply(headFromLeft),
    );
    const right = this.matrixWorldToPose(
      this.scratchEyeWorld.copy(this.scratchWorldFromHmd).multiply(headFromRight),
    );
    return { left, right };
  }

  private objectWorldTransformToPose(object: THREE.Object3D) {
    object.updateMatrixWorld(true);
    return this.matrixWorldToPose(object.matrixWorld);
  }

  private matrixWorldToPose(matrix: THREE.Matrix4) {
    const position = this.scratchPosePos;
    const quaternion = this.scratchPoseQuat;
    matrix.decompose(position, quaternion, this.scratchPoseScale);
    const inv = this.scratchPoseInv.copy(matrix).invert();
    return {
      position: new Float32Array([position.x, position.y, position.z]),
      quaternion: new Float32Array([quaternion.x, quaternion.y, quaternion.z, quaternion.w]),
      viewMatrix: new Float32Array(inv.elements),
    };
  }

  private projectionMatrixToHalfFovInRadians(matrixValues: ArrayLike<number>): number {
    const m5 = Number(matrixValues[5] ?? 0);
    if (!Number.isFinite(m5) || m5 === 0) {
      return (112 / 2) * (Math.PI / 180);
    }
    return Math.atan(1 / m5);
  }

  private applyExternalControllerData() {
    if (!this.xrDevice?.controllers) {
      return;
    }

    this.updateEmulatedControllersFromOpenVr();
  }

  private updateEmulatedControllersFromOpenVr() {
    if (!this.xrDevice?.controllers) {
      return;
    }

    const snapshot = this.directOpenVrInputSource.getSnapshot();
    const stepDt = this.beginEmulatedControllerDataFrame();
    try {
      // Reused payloads: this runs on every XR tick, and the tuple shape only has to be allocated
      // once — the values are rewritten below (see `emulatedControllerFrame` for the aliasing note).
      const [
        leftPoseData,
        rightPoseData,
        leftTriggerData,
        rightTriggerData,
        leftGrabData,
        rightGrabData,
      ] = this.emulatedControllerFrame;

      this.writeEmulatedPoseData(leftPoseData, snapshot.controllers.left);
      this.writeEmulatedPoseData(rightPoseData, snapshot.controllers.right);
      writeDigitalActionData(leftTriggerData, snapshot.controllers.left, "trigger");
      writeDigitalActionData(rightTriggerData, snapshot.controllers.right, "trigger");
      writeDigitalActionData(leftGrabData, snapshot.controllers.left, "grab");
      writeDigitalActionData(rightGrabData, snapshot.controllers.right, "grab");

      const nowMs = performance.now();
      const HAND_OCCLUSION_HOLD_MS = 1500;
      const HAND_OCCLUSION_PINCH_RELEASE_MS = 200;

      const syncHandOrController = (
        side: "left" | "right",
        poseData: OpenVrPoseActionData,
        triggerData: OpenVrDigitalActionData,
        grabData: OpenVrDigitalActionData,
      ) => {
        const handSnap = snapshot.hands[side];
        const xrHand = this.xrDevice?.hands?.[side];
        if (handSnap && xrHand) {
          this.emulatedHandModeActive[side] = true;
          setHandButtons(side, null);
          this.emulatedHandLastSeenAt[side] = nowMs;
          this.xrDevice?.setHandInputMode?.(side, "hand");
          xrHand.connected = true;
          xrHand.position?.set?.(
            handSnap.targetRayPosition[0]!,
            handSnap.targetRayPosition[1]!,
            handSnap.targetRayPosition[2]!,
          );
          xrHand.quaternion?.set?.(
            handSnap.targetRayQuaternion[0]!,
            handSnap.targetRayQuaternion[1]!,
            handSnap.targetRayQuaternion[2]!,
            handSnap.targetRayQuaternion[3]!,
          );
          xrHand.setCustomJointMatrices?.(handSnap.jointMatrices, handSnap.jointRadii);
          xrHand.setCustomGripMatrix?.(handSnap.jointMatrices.subarray(0, 16));
          xrHand.updatePinchValue?.(handSnap.pinch);
          return;
        }
        // Keep the logical XRHand alive across brief optical occlusions (e.g. reaching for the
        // other wrist) so IWER does not emit an inputsourceschange that unmounts the hand and
        // cancels active grabs. Switch back immediately if a physical controller becomes active.
        const missingMs = nowMs - this.emulatedHandLastSeenAt[side];
        if (
          this.emulatedHandModeActive[side] &&
          xrHand &&
          !this.directOpenVrInputSource.isPhysicalControllerActive(side) &&
          missingMs < HAND_OCCLUSION_HOLD_MS
        ) {
          xrHand.connected = true;
          if (missingMs >= HAND_OCCLUSION_PINCH_RELEASE_MS) {
            xrHand.updatePinchValue?.(0);
          }
          return;
        }
        this.emulatedHandModeActive[side] = false;
        this.xrDevice?.setHandInputMode?.(side, "controller");
        this.updateControllerState(
          this.xrDevice?.controllers?.[side],
          side,
          poseData,
          triggerData,
          grabData,
          stepDt,
        );
      };

      syncHandOrController("left", leftPoseData, leftTriggerData, leftGrabData);
      syncHandOrController("right", rightPoseData, rightTriggerData, rightGrabData);
    } finally {
      this.endEmulatedControllerDataFrame();
    }
  }

  /** Fills `target` from the live OpenVR snapshot without allocating. */
  private writeEmulatedPoseData(
    target: OpenVrPoseActionData,
    controller: DirectOpenVrInputSnapshot["controllers"]["left"],
  ): void {
    const pose = target.pose;
    if (controller == null) {
      target.bActive = 0;
      pose.bPoseIsValid = 0;
      pose.bDeviceIsConnected = 0;
      return;
    }
    target.bActive = 1;
    pose.bPoseIsValid = 1;
    pose.bDeviceIsConnected = 1;
    writeQuaternionToMatrix3x4(
      pose.mDeviceToAbsoluteTracking.m,
      controller.quaternion,
      controller.position,
    );
  }

  private updateControllerState(
    controller: XrControllerBridge | undefined,
    handedness: "left" | "right",
    poseData: OpenVrPoseActionData,
    triggerData: OpenVrDigitalActionData,
    grabData: OpenVrDigitalActionData,
    stepDtSec: number,
  ) {
    if (!controller) {
      return;
    }

    const pose = poseData?.pose;
    const tracking = pose?.mDeviceToAbsoluteTracking?.m;
    const isConnected = Boolean(poseData?.bActive) && Boolean(pose?.bPoseIsValid) &&
      Array.isArray(tracking);
    // These IWER controllers are the stable logical left/right endpoints of the
    // OpenVR bridge, not mirrors of one particular tracked-device index. VRLink
    // can briefly invalidate a physical Quest controller pose and assign the
    // same hand role to one of its temporary `shuttlecock` devices. Toggling
    // `connected` here makes IWER emit an input-sources remove/add pair; React
    // then destroys and recreates every ray/grab pointer for that hand in the
    // middle of a UI interaction. Keep the logical source connected and retain
    // its last pose through those gaps. Button values are still updated first,
    // so a missing OpenVR source releases trigger/squeeze rather than leaving a
    // captured or active UI control stuck down.
    controller.connected = true;
    // While a decoupled UI actor (chromeUi / settingsUi) owns ray focus for this hand, suppress
    // webxr's local trigger/squeeze so clicks and grabs cannot pass through onto displays behind it
    // (keep squeeze active if webxr is already mid-grab so releases still complete cleanly).
    const externalFocus = getExternalRayFocus(handedness) != null;
    const pushed = this.directOpenVrInputSource.getSnapshot().controllers[handedness];
    setHandButtons(handedness, {
      trigger: Boolean(triggerData?.bState),
      squeeze: Boolean(grabData?.bState),
      force: pushed?.grabForce,
      stick: pushed ? Math.hypot(pushed.joystick[0] ?? 0, pushed.joystick[1] ?? 0) : 0,
    });
    const taken = takenHandButtons(handedness);
    controller.updateButtonValue?.(
      "trigger",
      !externalFocus && !taken.trigger && triggerData?.bState ? 1 : 0,
    );
    controller.updateButtonValue?.(
      "squeeze",
      (!externalFocus || isHandGrabbing(handedness)) && !taken.squeeze && grabData?.bState ? 1 : 0,
    );
    if (!isConnected) {
      if (handedness === "left") {
        this.emulatedControllerPosInited.left = false;
      } else {
        this.emulatedControllerPosInited.right = false;
      }
      return;
    }

    const m = tracking;
    const baseQuaternion = this.matrix3x4ToQuaternion(m);
    const correctedQuaternion = new THREE.Quaternion(
      baseQuaternion[0],
      baseQuaternion[1],
      baseQuaternion[2],
      baseQuaternion[3],
    );
    const rawX = m[0][3];
    const rawY = m[1][3];
    const rawZ = m[2][3];
    const lerpA = this.emulatedControllerPosLerp;
    const vMax = this.emulatedControllerMaxHandMps;
    const lastRaw = handedness === "left"
      ? this.emulatedControllerRawPrevLeft
      : this.emulatedControllerRawPrevRight;
    const smooth = handedness === "left"
      ? this.emulatedControllerPosLeft
      : this.emulatedControllerPosRight;
    const inited = handedness === "left"
      ? this.emulatedControllerPosInited.left
      : this.emulatedControllerPosInited.right;
    let tx = rawX;
    let ty = rawY;
    let tz = rawZ;
    if (vMax > 0 && inited) {
      this.tempEmulatedControllerRawDelta.set(
        rawX - lastRaw.x,
        rawY - lastRaw.y,
        rawZ - lastRaw.z,
      );
      const maxDelta = vMax * stepDtSec;
      const dLen = this.tempEmulatedControllerRawDelta.length();
      if (dLen > maxDelta && dLen > 1e-20) {
        this.tempEmulatedControllerRawDelta.multiplyScalar(maxDelta / dLen);
        tx = lastRaw.x + this.tempEmulatedControllerRawDelta.x;
        ty = lastRaw.y + this.tempEmulatedControllerRawDelta.y;
        tz = lastRaw.z + this.tempEmulatedControllerRawDelta.z;
      }
    }
    lastRaw.set(rawX, rawY, rawZ);
    if (lerpA <= 0) {
      controller.position?.set?.(tx, ty, tz);
    } else if (!inited) {
      smooth.set(tx, ty, tz);
      controller.position?.set?.(smooth.x, smooth.y, smooth.z);
    } else {
      this.tempEmulatedControllerPosTarget.set(tx, ty, tz);
      smooth.lerp(this.tempEmulatedControllerPosTarget, lerpA);
      controller.position?.set?.(smooth.x, smooth.y, smooth.z);
    }
    if (handedness === "left") {
      this.emulatedControllerPosInited.left = true;
    } else {
      this.emulatedControllerPosInited.right = true;
    }
    controller.quaternion?.set?.(
      correctedQuaternion.x,
      correctedQuaternion.y,
      correctedQuaternion.z,
      correctedQuaternion.w,
    );
  }

  private matrix3x4ToQuaternion(
    matrix:
      | [
        [number, number, number, number],
        [number, number, number, number],
        [number, number, number, number],
      ]
      | number[][],
  ): [number, number, number, number] {
    const m00 = matrix[0][0];
    const m01 = matrix[0][1];
    const m02 = matrix[0][2];
    const m10 = matrix[1][0];
    const m11 = matrix[1][1];
    const m12 = matrix[1][2];
    const m20 = matrix[2][0];
    const m21 = matrix[2][1];
    const m22 = matrix[2][2];
    const trace = m00 + m11 + m22;

    if (trace > 0) {
      const s = Math.sqrt(trace + 1.0) * 2;
      return [
        (m21 - m12) / s,
        (m02 - m20) / s,
        (m10 - m01) / s,
        0.25 * s,
      ];
    }
    if (m00 > m11 && m00 > m22) {
      const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2;
      return [
        0.25 * s,
        (m01 + m10) / s,
        (m02 + m20) / s,
        (m21 - m12) / s,
      ];
    }
    if (m11 > m22) {
      const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2;
      return [
        (m01 + m10) / s,
        0.25 * s,
        (m12 + m21) / s,
        (m02 - m20) / s,
      ];
    }
    const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2;
    return [
      (m02 + m20) / s,
      (m12 + m21) / s,
      0.25 * s,
      (m10 - m01) / s,
    ];
  }

  private getOverlayLookRotationMatrix(): Float32Array {
    const poseQuaternion = this.latestShadowPose?.viewerQuaternion;
    const deviceQuaternion = (this.xrDevice as {
      quaternion?: {
        quat?: ArrayLike<number>;
        x?: number;
        y?: number;
        z?: number;
        w?: number;
      };
    } | null)?.quaternion;

    const quatValues = poseQuaternion
      ? [
        Number(poseQuaternion[0] ?? 0),
        Number(poseQuaternion[1] ?? 0),
        Number(poseQuaternion[2] ?? 0),
        Number(poseQuaternion[3] ?? 1),
      ] as const
      : deviceQuaternion?.quat
      ? [
        Number(deviceQuaternion.quat[0] ?? 0),
        Number(deviceQuaternion.quat[1] ?? 0),
        Number(deviceQuaternion.quat[2] ?? 0),
        Number(deviceQuaternion.quat[3] ?? 1),
      ] as const
      : deviceQuaternion
      ? [
        Number(deviceQuaternion.x ?? 0),
        Number(deviceQuaternion.y ?? 0),
        Number(deviceQuaternion.z ?? 0),
        Number(deviceQuaternion.w ?? 1),
      ] as const
      : null;

    if (!quatValues) {
      return new Float32Array(new THREE.Matrix4().identity().elements);
    }

    return this.getOverlayLookRotationMatrixFromQuaternion(quatValues);
  }

  private getOverlayLookRotationMatrixFromQuaternion(quatValues: ArrayLike<number>): Float32Array {
    const worldFromHmd = new THREE.Matrix4().makeRotationFromQuaternion(
      new THREE.Quaternion(
        Number(quatValues[0] ?? 0),
        Number(quatValues[1] ?? 0),
        Number(quatValues[2] ?? 0),
        Number(quatValues[3] ?? 1),
      ),
    );
    return this.getOverlayLookRotationMatrixFromWorldHmd(
      new Float32Array(worldFromHmd.elements),
    );
  }

  private getOverlayLookRotationMatrixFromWorldHmd(
    worldFromHmdValues: ArrayLike<number>,
  ): Float32Array {
    const hmdFromWorld = new THREE.Matrix4()
      .fromArray(worldFromHmdValues as unknown as number[])
      .invert();
    const zFlip = new THREE.Matrix4().makeScale(1, 1, -1);
    const lookRotation = new THREE.Matrix4();
    lookRotation.multiplyMatrices(hmdFromWorld, zFlip);
    return new Float32Array(lookRotation.elements);
  }
}
