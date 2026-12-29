import { actorState, PostMan } from "../submodules/stageforge/mod.ts";
import type { CaptureChoice } from "../classes/environment/captureChoice.ts";
import {
  textureBoundsForDirectXCrop,
  textureBoundsForTopDownCrop,
  withOverlayFlipY,
} from "../classes/overlayTextureFlip.ts";
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import { P } from "../submodules/OpenVR_TS_Bindings_Deno/pointers.ts";
import { createStruct, stringToPointer } from "../submodules/OpenVR_TS_Bindings_Deno/utils.ts";
import { type DmabufBankPool, OverlayPresenterNative } from "../classes/overlayPresenterNative.ts";
import { getPetplayLogger, initLogging } from "../classes/logging.ts";

initLogging({ actor: "displayOverlayHost" });
const log = getPetplayLogger("displayOverlayHost");
const capLog = getPetplayLogger(["displayOverlayHost", "capture"]);
import { Buffer } from "node:buffer";
import { wait } from "../classes/utils.ts";
import { FrameReceiver } from "../classes/ScreenCapturer/frameReceiver.ts";
import {
  type DmabufFrame,
  DmabufFrameReceiver,
  DRM_FORMAT_ARGB8888,
  DRM_FORMAT_XRGB8888,
} from "../classes/ScreenCapturer/dmabufFrameReceiver.ts";
import {
  type DmabufTexture,
  importDmabufTexture,
  linearPitch,
  readDmabufTexture,
  releaseDmabufTexture,
} from "../classes/glDmabufTexture.ts";
import {
  type CapturedFrame,
  clampCaptureFps,
  DEFAULT_CAPTURE_FPS,
} from "../classes/ScreenCapturer/scclass.ts";
import type { OpenGLManager } from "../classes/openglManager.ts";
import { getOverlayTransformAbsolute, setOverlayTransform } from "../classes/openvrTransform.ts";
import { matrixEquals } from "../classes/matrixutils.ts";
import { isLayoutVisibilityAction } from "../classes/environment/wristMenu/types.ts";
import { OpenVrRuntime } from "../classes/openVrRuntime.ts";
import {
  type FollowReleasePayload,
  OverlayPoseDriver,
  syncUniverse,
} from "../classes/overlayPoseDriver.ts";
import {
  forgetTintedOverlays,
  type OverlayTint,
  setOverlayTint,
  setTintedOverlayColor,
} from "../classes/overlayTint.ts";
import type { ToastInput } from "../classes/environment/toastStore.ts";
import { usesOpenXr } from "../classes/xrRuntime.ts";
import { DesktopFrameShmWriter } from "../classes/desktopFrameShm.ts";

const desktopShmWriter = new DesktopFrameShmWriter();

/**
 * With OpenXR there are no SteamVR overlays: this host only captures, and the renderer draws the
 * displays from shared memory, as SteamVR's projection mode does.
 */
const captureOnly = usesOpenXr();

const state = actorState({
  name: "display_overlay_host",
  overlayClass: null as OpenVR.IVROverlay | null,
  overlayHandle: 0n,
  cursorWorkspacePosition: null as { x: number; y: number } | null,
  cursorInputSequence: 0,
  cursorDiagnostics: null as {
    workspace: [number, number];
    framePixels: [number, number];
  } | null,
  isRunning: false,
  isStarting: false,
  suppressedForProjection: false,
  lastStartError: null as string | null,
  glManager: null as OpenGLManager | null,
  /** Where the capture helper streams frames; `desktopSource` runs the helper. */
  frameReceiver: null as FrameReceiver | null,
  /** This machine's capture actor (`rdp/desktopSource.ts`), set by `SETDESKTOPSOURCE`. */
  desktopSource: null as string | null,
  textureStructPtr: null as Deno.PointerValue<OpenVR.Texture> | null,
  textureReady: false,
  lastWidthMeters: -1,
  lastHmd: null as OpenVR.HmdMatrix34 | null,
  lastDeviceIndex: undefined as number | undefined,
  /** IVRSystem, to sample a controller pose when a carried screen is released. */
  systemPointer: null as bigint | null,
  lastAlpha: -1,
  lastCurvature: -1,
  captureFrames: 0,
  captureFps: DEFAULT_CAPTURE_FPS,
  captureFramesPresented: 0,
  captureFrameWidth: 1,
  captureFrameHeight: 1,
  lastStartConfig: null as StartDesktopPayload | null,
  restartTimerId: null as ReturnType<typeof setTimeout> | null,
  visible: false,
  shuttingDown: false,
  /**
   * A media worker's frame socket the capture also publishes to (GPU encode for streaming);
   * `PETPLAY_DESKTOP_MEDIA_SOCKET` or `SETDESKTOPMEDIASOCKET` (the scene stream's desktop feed).
   */
  mediaSocketPath: (Deno.env.get("PETPLAY_DESKTOP_MEDIA_SOCKET") || null) as string | null,
  /** Central `overlayRenderOwner` actor id, for handing off zero-copy display textures. */
  renderOwnerActor: null as string | null,
  renderOwnerNativePanels: false,
});

let frameReceiverPromise: Promise<FrameReceiver> | null = null;

/** Actor that shows our status to the user (the webxr actor's toasts), set by SUBSCRIBESTATUS. */
let statusListener: string | null = null;

function postStatusToast(toast: ToastInput): void {
  if (statusListener == null) return;
  try {
    PostMan.PostMessage({ target: statusListener, type: "TOAST", payload: toast });
  } catch {
    // The listener may be shutting down.
  }
}

/** What the user picked to capture, once known. */
let captureChoice: CaptureChoice | null = null;

function postCaptureChoice(): void {
  if (statusListener == null || captureChoice == null) return;
  try {
    PostMan.PostMessage({ target: statusListener, type: "CAPTURECHOICE", payload: captureChoice });
  } catch {
    // The listener may be shutting down.
  }
}

const CAPTURE_NOTICE = { id: "desktop-capture" };

/** desktopSource's capture events, as the toasts the overlay host used to raise itself. */
function relayCaptureStatus(
  status: { event?: string; message?: string; choice?: CaptureChoice },
): void {
  if (status?.event === "picked") {
    captureChoice = status.choice ?? {};
    postCaptureChoice();
    return;
  }
  if (status?.event === "requesting") {
    postStatusToast({ title: "Waiting for desktop capture", content: status.message, hud: { ...CAPTURE_NOTICE, icon: "🖥️" } });
  } else if (status?.event === "lost") {
    postStatusToast({ title: "Desktop capture unavailable", content: "Waiting for the desktop service; retrying automatically…", tone: "warning", hud: CAPTURE_NOTICE });
  } else if (status?.event === "recovered") {
    postStatusToast({ title: "Desktop capture reconnected", hud: { ...CAPTURE_NOTICE, icon: "🖥️" } });
  } else if (status?.event === "unavailable") {
    postStatusToast({
      title: "Desktop capture unavailable",
      content: (status.message ? `${status.message} ` : "The screen-sharing request did not complete. ") +
        "Close and reopen the PetPlay desktop viewer to retry.",
      tone: "warning",
      hud: { ...CAPTURE_NOTICE, seconds: 12 },
    });
  }
}

const openVrRuntime = new OpenVrRuntime("Display overlay host OpenVR");

const START_DESKTOP_MAX_ATTEMPTS = 4;
const START_DESKTOP_RETRY_WAIT_MS = 450;
const START_DESKTOP_DEFERRED_RETRY_MS = 2_000;

function getWebxrFrameLogsEnabled(): boolean {
  const raw = Deno.args.find((a) => a.startsWith("--webxr-frame-logs"));
  if (raw == null) {
    return false;
  }
  const v = raw.split("=", 2)[1]?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

type StartDesktopPayload = {
  /** Unique OpenVR overlay key. */
  overlayKey: string;
  /** Short label in the dashboard. */
  displayName: string;
  /** Drive desktop / screen texture into the overlay. */
  runScreenCapture: boolean;
  /**
   * When capture is on: 0 = stream until STOP; otherwise N frames then stop capture (overlay stays).
   */
  captureFrameLimit?: number;
  /** Maximum unique desktop frames uploaded to OpenGL/OpenVR each second. */
  captureFps?: number;
  /** Meters: physical width of the overlay quad (default matches WebXR 16:9 default height). */
  initialWidthMeters?: number;
  /** `true` to enable OpenVR mouse input on the overlay (desktop / interaction). */
  enableMouseInput?: boolean;
};

type SyncDisplayPosePayload = {
  hmd: OpenVR.HmdMatrix34;
  widthMeters: number;
  /** Overlay alpha, 0..1; absent means opaque. */
  opacity?: number;
  /** `SetOverlayCurvature`, 0..1; absent means flat. */
  curvature?: number;
  /** When set, `hmd` is relative to this tracked device (a controller carrying the window). */
  deviceIndex?: number;
  /**
   * A smoothed carry: this host smooths the grabbing pointer's frame (device × `deviceToPose`,
   * column-major) on its own vsync-paced frames and sets the absolute transform, as the renderer
   * does for the window's other parts. Device-relative attachment would be rigid.
   */
  smoothing?: number;
  relativeCarry?: boolean;
  deviceToPose?: number[];
  /** An absolute `hmd` is in raw tracking (webxr's anchored playspace frame), not Standing. */
  rawUniverse?: boolean;
};

type WorkspaceCrop = { x: number; y: number; width: number; height: number };
type SyncVirtualDisplayPayload = SyncDisplayPosePayload & {
  id: string;
  crop: WorkspaceCrop;
  name?: string;
  hqQuad?: boolean;
};
type VirtualOverlay = SyncVirtualDisplayPayload & {
  handle: bigint;
  appliedAlpha?: number;
  appliedCurvature?: number;
};

/**
 * Diagnostics for smoothed carries (last 600 entries): `f` a loop frame (ms, vsync index, ms after
 * vsync when the transform was set, pointer position), `s` a carry sync (how far the window's
 * pointer-relative offset moved, metres / degrees).
 */
const carryTrace: Array<Record<string, number | string>> = [];
function traceCarry(entry: Record<string, number | string>): void {
  carryTrace.push(entry);
  if (carryTrace.length > 600) carryTrace.shift();
}

const poseDriver = new OverlayPoseDriver("display-host", { onTrace: traceCarry });

const virtualOverlays = new Map<string, VirtualOverlay>();
const pendingVirtualDisplays = new Map<string, SyncVirtualDisplayPayload>();
const virtualOverlayRemovalTimers = new Map<string, ReturnType<typeof setTimeout>>();
const VIRTUAL_OVERLAY_REMOVAL_GRACE_MS = 250;

type SetFrameDataPayload = {
  pixels: string | number[];
  encoding?: string;
  width: number;
  height: number;
};

function setTransformSafe(
  transform: OpenVR.HmdMatrix34,
  deviceIndex?: number,
  rawUniverse?: boolean,
) {
  if (!state.overlayClass || !state.overlayHandle) return;
  setOverlayTransform(
    state.overlayClass,
    state.overlayHandle,
    transform,
    deviceIndex,
    syncUniverse(rawUniverse),
  );
}

new PostMan(
  state,
  {
    __INIT__: (_payload: void) => {
      PostMan.setTopic("muffin");
      if (!captureOnly) initializeDisplayOverlayOpenVr();
      desktopShmWriter.reset();
      // Listening early, so capture can start the moment desktopSource is known.
      void ensureFrameReceiver().catch((error) =>
        capLog.error("frame receiver failed: {error}", { error })
      );
    },
    __SHUTDOWN__: async (_payload: unknown) => {
      state.shuttingDown = true;
      await stopDisplayOverlayHost();
      closeZeroCopy();
      forgetTintedOverlays();
      releaseDisplayOverlayOpenVr();
    },
    SETOVERLAYTINT: (tint: OverlayTint) => setOverlayTint(tint),
    /** For one picture (`classes/scenePicture.ts`). Whether the desktop's pixels are coming. */
    SHAREDESKTOPPIXELS: () => shareDesktopPixels(),
    __HEALTH__: (_payload: unknown) => {
      return getDisplayOverlayHostStatus();
    },
    // A hot reload must keep the desktop: the capture source and the screens webxr registered
    // (webxr only re-sends a screen when it changes, so a reload that forgets them loses them).
    __SNAPSHOT__: (_payload: unknown) => {
      return {
        startConfig: state.lastStartConfig,
        visible: state.visible,
        desktopSource: state.desktopSource,
        captureFps: state.captureFps,
        mediaSocketPath: state.mediaSocketPath,
        virtualDisplays: [...pendingVirtualDisplays.values()],
      };
    },
    /** `C,x,y`: where to composite the cursor. Input itself goes through desktopInput. */
    INPUTCONTROL: (payload: string) => {
      if (typeof payload === "string" && payload.startsWith("C,")) {
        updateCursorFromPointerControl(payload);
      }
    },
    __RESTORE__: (
      payload: {
        startConfig?: StartDesktopPayload | null;
        visible?: boolean;
        desktopSource?: string | null;
        captureFps?: number;
        mediaSocketPath?: string | null;
        virtualDisplays?: SyncVirtualDisplayPayload[];
      } | null,
    ) => {
      if (payload?.captureFps != null) state.captureFps = payload.captureFps;
      if (payload?.mediaSocketPath !== undefined) state.mediaSocketPath = payload.mediaSocketPath;
      for (const sync of payload?.virtualDisplays ?? []) {
        // A carry in flight does not survive the reload: land it where it was last sent.
        pendingVirtualDisplays.set(sync.id, { ...sync, smoothing: undefined });
      }
      if (payload?.desktopSource) {
        const source = payload.desktopSource;
        setTimeout(() => {
          PostMan.PostMessage({ target: state.id, type: "SETDESKTOPSOURCE", payload: source });
        }, 0);
      }
      if (payload?.startConfig) {
        state.lastStartConfig = payload.startConfig;
        state.visible = payload.visible ?? false;
        if (state.visible) {
          setTimeout(() => {
            PostMan.PostMessage({
              target: state.id,
              type: "STARTDESKTOP",
              payload: payload.startConfig,
            });
          }, 0);
        }
      }
      return true;
    },
    SUBSCRIBESTATUS: (payload: string) => {
      statusListener = payload;
      postCaptureChoice();
    },
    STARTDESKTOP: (payload: StartDesktopPayload) => {
      if (!captureOnly && !state.overlayClass) {
        throw new Error("Display overlay host OpenVR runtime is not initialized");
      }
      state.lastStartConfig = payload;
      void startDesktopWithRetry(payload).catch((error) => {
        log.error("STARTDESKTOP unhandled failure: {error}", {
          error: error instanceof Error ? error.message : String(error),
        });
        scheduleDeferredStartRetry(payload);
      });
    },
    /** `{ path }`: also publish captured frames to this media worker socket; `null` stops. */
    SETDESKTOPMEDIASOCKET: (payload: { path: string | null }) => {
      const path = typeof payload?.path === "string" && payload.path ? payload.path : null;
      state.mediaSocketPath = path;
      if (state.desktopSource) {
        PostMan.PostMessage({
          target: state.desktopSource,
          type: "SETMEDIASOCKET",
          payload: { path },
        });
      }
      return getDisplayOverlayHostStatus();
    },
    /** The capture actor; capture starts here once it is known. */
    SETDESKTOPSOURCE: (actor: string) => {
      state.desktopSource = typeof actor === "string" && actor ? actor : null;
      if (!state.desktopSource) return getDisplayOverlayHostStatus();
      PostMan.PostMessage({ target: state.desktopSource, type: "SUBSCRIBESTATUS", payload: state.id });
      if (state.mediaSocketPath) {
        PostMan.PostMessage({
          target: state.desktopSource,
          type: "SETMEDIASOCKET",
          payload: { path: state.mediaSocketPath },
        });
      }
      void registerFrameSink();
      return getDisplayOverlayHostStatus();
    },
    CAPTURESTATUS: (status: { event?: string; message?: string; choice?: CaptureChoice }) =>
      relayCaptureStatus(status),
    DXGI_FRAME: (
      frame: { handle?: string; width?: number; height?: number; sequence?: number } | null,
    ) => {
      if (!frame || typeof frame.handle !== "string" || !/^\d+$/.test(frame.handle)) return;
      const nextHandle = BigInt(frame.handle);
      if (nextHandle === 0n) return;
      const width = Number(frame.width);
      const height = Number(frame.height);
      if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        return;
      }
      presentDxgiFrame(nextHandle, width, height);
    },
    CONFIGUREDESKTOP: (payload: StartDesktopPayload) => {
      state.lastStartConfig = payload;
      // The capturer is warmed at actor startup, before this config arrives, so
      // the helper is running at the default rate. Without this the configured
      // fps only moved the present-side gate and could never exceed it.
      state.captureFps = clampCaptureFps(payload.captureFps);
      void registerFrameSink();
      return getDisplayOverlayHostStatus();
    },
    /** Hide/show SteamVR display quad overlays when projection mode renders screens in-scene. */
    SETSUPPRESSOVERLAYSFORPROJECTION: (suppressed: boolean) => {
      state.suppressedForProjection = !!suppressed;
      if (state.overlayClass) {
        for (const entry of virtualOverlays.values()) {
          if (shouldShowVirtualOverlay(entry)) {
            state.overlayClass.ShowOverlay(entry.handle);
          } else {
            state.overlayClass.HideOverlay(entry.handle);
          }
        }
      }
      return { suppressed: state.suppressedForProjection, visible: state.visible };
    },
    WRIST_MENU_ACTION: (
      payload: { id: string; active: boolean },
    ) => {
      if (!isLayoutVisibilityAction(payload.id)) return getDisplayOverlayHostStatus();
      const reopening = payload.active && !state.visible;
      state.visible = payload.active;
      if (!payload.active) {
        if (state.overlayClass) {
          for (const entry of virtualOverlays.values()) {
            state.overlayClass.HideOverlay(entry.handle);
          }
        }
        return getDisplayOverlayHostStatus();
      }
      // Showing existing overlays doesn't run startup again. Explicitly retry a refused picker
      // on this user-driven hidden -> visible transition, even when the overlay already exists.
      if (reopening) void registerFrameSink();
      if (state.overlayClass && virtualOverlays.size > 0) {
        for (const entry of virtualOverlays.values()) {
          if (shouldShowVirtualOverlay(entry)) {
            state.overlayClass.ShowOverlay(entry.handle);
          }
        }
      } else if (state.lastStartConfig) {
        void startDesktopWithRetry(state.lastStartConfig);
      }
      return getDisplayOverlayHostStatus();
    },
    SYNCDISPLAYPOSE: (sync: SyncDisplayPosePayload) => {
      if (!state.overlayClass || !state.overlayHandle) return;
      const alpha = sync.opacity ?? 1;
      const curvature = sync.curvature ?? 0;
      if (
        state.lastHmd && matrixEquals(state.lastHmd, sync.hmd) &&
        state.lastDeviceIndex === sync.deviceIndex &&
        state.lastWidthMeters === sync.widthMeters &&
        state.lastAlpha === alpha &&
        state.lastCurvature === curvature
      ) {
        return;
      }
      if (state.lastAlpha !== alpha) {
        setOverlayAlphaLogged(state.overlayHandle, alpha, "display");
        state.lastAlpha = alpha;
      }
      if (state.lastCurvature !== curvature) {
        setOverlayCurvatureLogged(state.overlayHandle, curvature, "display");
        state.lastCurvature = curvature;
      }
      if (state.lastWidthMeters !== sync.widthMeters) {
        const wErr = state.overlayClass.SetOverlayWidthInMeters(
          state.overlayHandle,
          sync.widthMeters,
        );
        if (wErr !== OpenVR.OverlayError.VROverlayError_None) {
          log.warning("SetOverlayWidthInMeters failed: {error}", {
            error: OpenVR.OverlayError[wErr] ?? wErr,
          });
        }
        state.lastWidthMeters = sync.widthMeters;
      }
      poseDriver.sync("__main__", state.overlayHandle, sync, () => {
        setTransformSafe(sync.hmd, sync.deviceIndex, sync.rawUniverse);
      });
      state.lastHmd = sync.hmd;
      state.lastDeviceIndex = sync.deviceIndex;
    },
    SYNCVIRTUALDISPLAY: (sync: SyncVirtualDisplayPayload) => {
      const removalTimer = virtualOverlayRemovalTimers.get(sync.id);
      if (removalTimer != null) {
        clearTimeout(removalTimer);
        virtualOverlayRemovalTimers.delete(sync.id);
      }
      pendingVirtualDisplays.set(sync.id, sync);
      if (!state.isRunning || !state.overlayClass || !state.textureStructPtr) return;
      syncVirtualDisplay(sync);
    },
    SETRENDEROWNER: (
      payload: { renderOwner?: string | null; nativePanels?: boolean } | null | undefined,
    ) => {
      state.renderOwnerActor = payload?.renderOwner ?? null;
      state.renderOwnerNativePanels = payload?.nativePanels === true;
      if (delegatingToRenderOwner()) {
        hideLocalVirtualOverlays();
        if (dxgiZeroCopy.handle !== 0n) {
          publishDxgiToRenderOwner(
            dxgiZeroCopy.handle,
            state.captureFrameWidth,
            state.captureFrameHeight,
          );
        }
      }
      return true;
    },
    FOLLOWSTART: (payload?: { anchor?: number[] | null } | null) => {
      poseDriver.handleFollowStart(payload?.anchor);
    },
    FOLLOWRELEASE: (payload: FollowReleasePayload) => {
      poseDriver.handleFollowRelease(payload, (target, seq, pose) => {
        PostMan.PostMessage({ target, type: "FOLLOWRELEASED", payload: { seq, pose } });
      });
    },
    REMOVEVIRTUALDISPLAY: (payload: { id: string }) => {
      pendingVirtualDisplays.delete(payload.id);
      const previousTimer = virtualOverlayRemovalTimers.get(payload.id);
      if (previousTimer != null) clearTimeout(previousTimer);
      // React development/StrictMode can replay an effect cleanup immediately before
      // mounting the same display again. Give the replacement SYNC a chance to cancel
      // removal so that transient UI reconciliation cannot destroy a live OpenVR handle.
      const timer = setTimeout(() => {
        virtualOverlayRemovalTimers.delete(payload.id);
        if (pendingVirtualDisplays.has(payload.id)) return;
        const entry = virtualOverlays.get(payload.id);
        if (!entry || !state.overlayClass) return;
        state.overlayClass.HideOverlay(entry.handle);
        state.overlayClass.DestroyOverlay(entry.handle);
        virtualOverlays.delete(payload.id);
        poseDriver.remove(payload.id);
        if (entry.handle === state.overlayHandle) state.overlayHandle = 0n;
      }, VIRTUAL_OVERLAY_REMOVAL_GRACE_MS);
      virtualOverlayRemovalTimers.set(payload.id, timer);
    },
    SETFRAMEDATA: (framePayload: SetFrameDataPayload) => {
      if (!state.isRunning) return;
      if (!state.textureStructPtr) throw new Error("no texture struct");
      if (!state.overlayClass) throw new Error("no overlay");
      if (!framePayload.pixels) throw new Error("pixels undefined");

      let pixelsArray: Uint8Array;
      if (framePayload.encoding === "base64") {
        const buffer = Buffer.from(framePayload.pixels as string, "base64");
        pixelsArray = new Uint8Array(
          buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
        );
      } else {
        pixelsArray = new Uint8Array(framePayload.pixels as number[]);
      }
      if (!isUploadableBgraFrame(pixelsArray, framePayload.width, framePayload.height)) {
        throw new Error(
          `invalid frame ${framePayload.width}x${framePayload.height} (${pixelsArray.byteLength} bytes)`,
        );
      }
      if (!state.glManager) throw new Error("glManager is null");
      updateCaptureDimensions(framePayload.width, framePayload.height);
      state.glManager.createTextureFromData(pixelsArray, framePayload.width, framePayload.height);
      drawCursorIntoFrame();
      publishDesktopFrame();
      state.textureReady = true;
      for (const entry of virtualOverlays.values()) {
        const error = setDesktopTexture(entry.handle);
        if (error !== OpenVR.OverlayError.VROverlayError_None) {
          log.warning("SetOverlayTexture({entryId}): {error}", {
            entryId: entry.id,
            error: OpenVR.OverlayError[error] ?? error,
          });
        }
      }
    },
    GETOVERLAYLOCATION: () => {
      if (!state.overlayClass || !state.overlayHandle) return;
      return getOverlayTransformAbsolute(state.overlayClass, state.overlayHandle);
    },
    SETOVERLAYLOCATION: (payload: OpenVR.HmdMatrix34) => {
      setTransformSafe(payload);
    },
    STOP: async () => {
      await stopDisplayOverlayHost();
      return true;
    },
  } as const,
);

function initializeDisplayOverlayOpenVr(): void {
  const pointers = openVrRuntime.initialize({
    overlay: "required",
    system: "optional",
    // Carried windows take the compositor's own poses (`GetLastPoses`), as other overlays do.
    identity: {
      appKey: "petplay.display-overlay-host",
      name: "PetPlay Display Overlay Host",
    },
  });
  if (!pointers.overlay) throw new Error("Display overlay host IVROverlay unavailable");
  state.overlayClass = new OpenVR.IVROverlay(pointers.overlay);
  if (overlayFnTable !== pointers.overlay) sharedDesktop.presenter = null;
  overlayFnTable = pointers.overlay;
  state.systemPointer = pointers.system == null
    ? null
    : BigInt(Deno.UnsafePointer.value(pointers.system as Deno.PointerObject));
  if (Deno.build.os === "windows" && pointers.system != null) {
    try {
      const adapter = new Int32Array(1);
      new OpenVR.IVRSystem(pointers.system).GetDXGIOutputInfo(Deno.UnsafePointer.of(adapter));
      if (adapter[0] >= 0) dxgiZeroCopy.adapterIndex = adapter[0];
    } catch {
      // Fall back to default DXGI adapter.
    }
  }
  poseDriver.setRuntime(state.overlayClass, pointers.system ?? null, pointers.overlay ?? null);
  log.info("process-local IVROverlay ready ({actorId})", { actorId: state.id });
}

function releaseDisplayOverlayOpenVr(): void {
  state.overlayClass = null;
  state.systemPointer = null;
  poseDriver.dispose();
  if (Deno.build.os === "linux") {
    openVrRuntime.deferReleaseToProcessExit();
  } else {
    openVrRuntime.shutdown();
  }
}

function getDisplayOverlayHostStatus() {
  return {
    carryTrace: carryTrace.slice(),
    running: state.isRunning,
    starting: state.isStarting,
    overlayReady: state.overlayClass != null,
    overlayHandleActive: state.overlayHandle !== 0n,
    cursorInputSequence: state.cursorInputSequence,
    cursor: state.cursorDiagnostics,
    virtualOverlays: [...virtualOverlays.values()].map((entry) => ({
      id: entry.id,
      handle: entry.handle,
      crop: entry.crop,
      name: entry.name ?? null,
    })),
    glReady: state.glManager != null,
    screenCaptureActive: state.frameReceiver?.connected ?? false,
    desktopSource: state.desktopSource,
    captureFps: state.captureFps,
    captureFramesPresented: state.captureFramesPresented,
    visible: state.visible,
    screenCapture: state.frameReceiver
      ? {
        port: state.frameReceiver.port,
        connected: state.frameReceiver.connected,
        receivedFrame: state.frameReceiver.hasReceivedFrame(),
      }
      : null,
    hasTextureStruct: state.textureStructPtr != null,
    textureReady: state.textureReady,
    /** How captured frames arrive: the compositor's DMA-BUFs, Windows DXGI, or CPU pixels. */
    frameTransport: dxgiZeroCopy.textureStructPtr != null
      ? "dxgi"
      : zeroCopy.heldTexture !== 0
      ? "dmabuf"
      : zeroCopy.unavailable
      ? `cpu (${zeroCopy.unavailable})`
      : zeroCopy.suspended
      ? "cpu (the renderer reads desktop pixels)"
      : "cpu",
    dxgiZeroCopy: {
      enabled: dxgiZeroCopy.enabled,
      adapterIndex: dxgiZeroCopy.adapterIndex,
      active: dxgiZeroCopy.textureStructPtr != null,
      framesPresented: dxgiZeroCopy.framesPresented,
    },
    zeroCopy: {
      socket: zeroCopy.receiver?.path ?? null,
      connected: zeroCopy.receiver?.connected ?? false,
      framesReceived: zeroCopy.receiver?.framesReceived ?? 0,
      framesPresented: zeroCopy.framesPresented,
      importedBuffers: zeroCopy.textures.size,
    },
    /** "dmabuf"/"dxgi" while frames go out as shared GPU images, else why the GL texture is used. */
    texturePath: dxgiZeroCopy.textureStructPtr != null
      ? "dxgi"
      : sharedDesktop.current !== 0n
      ? "dmabuf"
      : sharedDesktop.unavailable ?? (Deno.build.os === "linux" ? "gl (no frame yet)" : "gl"),
    lastStartError: state.lastStartError,
  };
}

function ensureFrameReceiver(): Promise<FrameReceiver> {
  if (state.frameReceiver) return Promise.resolve(state.frameReceiver);
  const logStats = getWebxrFrameLogsEnabled();
  frameReceiverPromise ??= FrameReceiver.start({
    onStats: ({ fps, avgLatency }) => {
      if (!logStats) return;
      capLog.debug("Display overlay — {fps} fps, {avgLatencyMs} ms", {
        fps: Number(fps.toFixed(1)),
        avgLatencyMs: Number(avgLatency.toFixed(1)),
      });
    },
  }).then((receiver) => {
    state.frameReceiver = receiver;
    return receiver;
  }).finally(() => frameReceiverPromise = null);
  return frameReceiverPromise;
}

/**
 * Ask desktopSource to stream to our receiver at our rate. Also how a refused capture is retried:
 * opening the desktop registers again.
 */
async function registerFrameSink(): Promise<void> {
  if (!state.desktopSource || state.shuttingDown) return;
  const receiver = await ensureFrameReceiver();
  try {
    await PostMan.PostMessage({
      target: state.desktopSource,
      type: "ADDFRAMESINK",
      payload: {
        port: receiver.port,
        fps: state.captureFps,
        dmabufSocket: ensureZeroCopyReceiver()?.path ?? null,
        ...(dxgiZeroCopy.enabled ? { dxgiShared: true, dxgiAdapter: dxgiZeroCopy.adapterIndex } : {}),
      },
    }, true);
  } catch (error) {
    state.lastStartError = `capture: ${error instanceof Error ? error.message : error}`;
    capLog.error("ADDFRAMESINK failed: {error}", { error: state.lastStartError });
  }
}

async function initGl(overlayName: string) {
  if (state.glManager) return;
  const { OpenGLManager } = await import("../classes/openglManager.ts");
  state.glManager = new OpenGLManager();
  state.glManager.initialize2D(overlayName);
  if (!state.glManager) throw new Error("glManager is null");
  state.glManager.setCursorSprite(
    createCursorPixels(),
    CURSOR_TEXTURE_WIDTH,
    CURSOR_TEXTURE_HEIGHT,
  );
}

function textureBoundsForCrop(crop: WorkspaceCrop): OpenVR.TextureBounds {
  return dxgiZeroCopy.textureStructPtr != null
    ? textureBoundsForDirectXCrop(crop)
    : textureBoundsForTopDownCrop(crop);
}

function createVirtualOverlayHandle(sync: SyncVirtualDisplayPayload): bigint {
  const overlay = state.overlayClass!;
  const baseKey = state.lastStartConfig?.overlayKey ?? "petplay.displayOverlayHost.desktop";
  const key = `${baseKey}.${sync.id}`;
  const createHandlePtr = P.BigUint64P<OpenVR.OverlayHandle>();
  let err = overlay.CreateOverlay(key, sync.name ?? sync.id, createHandlePtr);
  if (err === OpenVR.OverlayError.VROverlayError_KeyInUse) {
    const findPtr = P.BigUint64P<OpenVR.OverlayHandle>();
    const findError = overlay.FindOverlay(key, findPtr);
    if (findError !== OpenVR.OverlayError.VROverlayError_None) {
      throw new Error(`FindOverlay(${key}): ${OpenVR.OverlayError[findError]}`);
    }
    const stale = new Deno.UnsafePointerView(findPtr).getBigUint64();
    overlay.HideOverlay(stale);
    overlay.DestroyOverlay(stale);
    err = overlay.CreateOverlay(key, sync.name ?? sync.id, createHandlePtr);
  }
  if (err !== OpenVR.OverlayError.VROverlayError_None) {
    throw new Error(`CreateOverlay(${key}): ${OpenVR.OverlayError[err]}`);
  }
  const handle = new Deno.UnsafePointerView(createHandlePtr).getBigUint64();
  setTintedOverlayColor(overlay, handle);
  return handle;
}

const CURSOR_TEXTURE_WIDTH = 32;
const CURSOR_TEXTURE_HEIGHT = 32;
/** Half-extent of the composited cursor, in capture-frame pixels. */
const CURSOR_DRAW_SIZE_PX = 12;

function createCursorPixels(): Uint8Array {
  const pixels = new Uint8Array(CURSOR_TEXTURE_WIDTH * CURSOR_TEXTURE_HEIGHT * 4);
  for (let y = 0; y < CURSOR_TEXTURE_HEIGHT; y++) {
    for (let x = 0; x < CURSOR_TEXTURE_WIDTH; x++) {
      const distance = Math.hypot(x + 0.5 - 16, y + 0.5 - 16);
      if (distance > 10) continue;
      const offset = (y * CURSOR_TEXTURE_WIDTH + x) * 4;
      const channel = distance >= 7.5 ? 12 : 245;
      pixels[offset] = channel;
      pixels[offset + 1] = channel;
      pixels[offset + 2] = channel;
      pixels[offset + 3] = 255;
    }
  }
  return pixels;
}

/**
 * Position comes from PetPlay's own desktop input path (the `C,x,y` control
 * emitted alongside the uinput stream), not from the system cursor, so it
 * tracks the VR ray exactly rather than the smoothed compositor cursor.
 */
function updateCursorFromPointerControl(command: string): void {
  if (!command.startsWith("C,")) return;
  state.cursorInputSequence++;
  const [, xText, yText] = command.split(",", 3);
  const workspaceX = Number(xText);
  const workspaceY = Number(yText);
  if (!Number.isFinite(workspaceX) || !Number.isFinite(workspaceY)) return;
  state.cursorWorkspacePosition = { x: workspaceX, y: workspaceY };
  // Repaint immediately rather than waiting for the next desktop frame, so the
  // cursor stays responsive even when the capture stream is slow or stalled.
  if (COMPOSITE_CURSOR && state.textureReady && !state.suppressedForProjection) {
    drawCursorIntoFrame();
    submitTextureToOverlays();
  }
}

function shouldShowVirtualOverlay(entry: VirtualOverlay): boolean {
  // The renderer draws the displays then; showing ours too would leave a second copy in the room.
  if (delegatingToRenderOwner()) return false;
  return state.visible && (!state.suppressedForProjection || entry.hqQuad === true);
}

function anyNativeQuadActive(): boolean {
  if (captureOnly) return false;
  if (!state.suppressedForProjection) return true;
  for (const entry of virtualOverlays.values()) {
    if (entry.hqQuad === true) return true;
  }
  return false;
}

/** Re-hand the (now updated) texture to every visible virtual display overlay. */
function submitTextureToOverlays(): void {
  if (!anyNativeQuadActive()) return;
  if (!state.overlayClass || !state.textureStructPtr) return;
  publishDesktopFrame();
  for (const entry of virtualOverlays.values()) {
    if (shouldShowVirtualOverlay(entry)) setDesktopTexture(entry.handle);
  }
}

/** This process's IVROverlay function table, for the native presenter's shared-texture binds. */
let overlayFnTable: Deno.PointerValue = null;

/**
 * The desktop reaches SteamVR as shared DMA-BUF images (Linux), the way the native panels do.
 * Handing SteamVR the OpenGL texture instead makes it copy each frame of the 3840×1080 desktop
 * through its client-side interop, and vrcompositor aborted with "Vulkan transfer ring buffer
 * overflow" 6–60 s after the desktop overlay started, several times on 2026-11-29. Each finished
 * frame (cursor included) is copied on the GPU into the slot SteamVR is not showing; the GL path
 * remains the fallback if the shared pool cannot be made.
 */
const sharedDesktop = {
  presenter: null as OverlayPresenterNative | null,
  pool: null as DmabufBankPool | null,
  /** A pool replaced by a resize, destroyed once the overlays show the new one. */
  retired: null as DmabufBankPool | null,
  ipc: null as Deno.PointerValue,
  next: 0,
  /** Shared handle of the slot with the latest frame; 0n while the GL path is in use. */
  current: 0n,
  /** Why the shared path is off for this run (logged once); null while it is usable. */
  unavailable: null as string | null,
};

function createSharedDesktopPool(width: number, height: number): DmabufBankPool {
  if (!overlayFnTable) throw new Error("no IVROverlay function table");
  const presenter = sharedDesktop.presenter ??= new OverlayPresenterNative(overlayFnTable);
  if (!presenter.hasDmabufBanks) throw new Error("presenter library has no DMA-BUF banks");
  if (!sharedDesktop.ipc) {
    const errPtr = P.Int32P<OpenVR.InitError>();
    const ptr = OpenVR.VR_GetGenericInterface(
      stringToPointer("IVRIPCResourceManagerClient_003"),
      errPtr,
    );
    if (!ptr || new Deno.UnsafePointerView(errPtr).getInt32() !== OpenVR.InitError.VRInitError_None) {
      throw new Error("IVRIPCResourceManagerClient_003 unavailable");
    }
    sharedDesktop.ipc = ptr;
  }
  const pool = presenter.createDmabufBankPool(sharedDesktop.ipc, width, height, 2, 1);
  if (!pool) throw new Error(presenter.getDmabufBankLastError() || "createDmabufBankPool failed");
  return pool;
}

/**
 * Zero-copy capture (Linux): the compositor renders the desktop into linear DMA-BUFs that the
 * capture helper lends us (`DmabufFrameReceiver`). Each buffer is imported into GL once, and a
 * frame is one GPU draw from it into the shared slot plus the cursor. Without it, every frame is
 * read back from the GPU by the compositor, copied through the helper and TCP, and uploaded again
 * with `glTexSubImage2D`: 16.6 MB at 3840×1080, which held the GPU's graphics ring for ~1.4 ms per
 * frame and made vrcompositor miss vblank whenever they collided (traced 2026-11-29).
 *
 * The CPU path stays for what DMA-BUFs cannot serve: while the renderer reads desktop pixels from
 * the shm (`desktopShmWriter`, projection mode) it is used instead (`suspended`), and anything
 * failing turns zero-copy off for the run (`unavailable`). `PETPLAY_DESKTOP_DMABUF=0` disables it.
 */
const zeroCopy = {
  receiver: null as DmabufFrameReceiver | null,
  unavailable: (Deno.build.os !== "linux"
    ? "not Linux"
    : Deno.env.get("PETPLAY_DESKTOP_DMABUF") === "0"
    ? "PETPLAY_DESKTOP_DMABUF=0"
    : captureOnly
    ? "the OpenXR renderer reads desktop pixels"
    : null) as string | null,
  suspended: false,
  /** When the shm reader was last seen while suspended; resumes after a quiet spell. */
  shmReaderSeenAt: 0,
  /** Imported compositor buffers, by inode. */
  textures: new Map<bigint, DmabufTexture>(),
  /** The frame on screen, held (not returned to the compositor) so the cursor can be redrawn. */
  held: null as DmabufFrame | null,
  heldTexture: 0,
  heldWidth: 0,
  heldHeight: 0,
  framesPresented: 0,
};
const ZERO_COPY_RESUME_AFTER_MS = 2_000;

function zeroCopyWanted(): boolean {
  return zeroCopy.unavailable === null && !zeroCopy.suspended && sharedDesktop.unavailable === null;
}

/** The DMA-BUF socket to offer the helper, or null while zero-copy is off. */
function ensureZeroCopyReceiver(): DmabufFrameReceiver | null {
  if (!zeroCopyWanted()) return null;
  if (!zeroCopy.receiver) {
    try {
      zeroCopy.receiver = DmabufFrameReceiver.start();
    } catch (error) {
      zeroCopy.unavailable = `socket: ${error instanceof Error ? error.message : error}`;
      return null;
    }
    // Runs as long as the receiver, returning frames nobody shows, so none stay lent.
    void zeroCopyLoop(zeroCopy.receiver).catch((error) => {
      leaveZeroCopy(`frame loop: ${error instanceof Error ? error.message : error}`);
    });
  }
  return zeroCopy.receiver;
}

/** Give the held frame back and free every imported buffer (the GL context must be current). */
function releaseZeroCopyFrames(): void {
  if (zeroCopy.held) zeroCopy.receiver?.release(zeroCopy.held);
  zeroCopy.held = null;
  zeroCopy.heldTexture = 0;
  for (const imported of zeroCopy.textures.values()) {
    try {
      releaseDmabufTexture(imported);
    } catch {
      // The context may already be gone.
    }
  }
  zeroCopy.textures.clear();
}

/** Back to CPU frames: for the run (`reason`) or while the shm reader needs pixels (`null`). */
function leaveZeroCopy(reason: string | null): void {
  if (reason !== null) {
    zeroCopy.unavailable = reason;
    capLog.error("zero-copy capture off, using CPU frames: {reason}", { reason });
  } else {
    zeroCopy.suspended = true;
    zeroCopy.shmReaderSeenAt = performance.now();
    capLog.info("CPU frames while the renderer reads the desktop");
  }
  releaseZeroCopyFrames();
  // The overlays still show the slot of the last frame until CPU frames replace it.
  void registerFrameSink();
}

/**
 * Puts the desktop as it is shown now in the shared memory, once. A steady reader there ends
 * zero-copy, which restarts the capture; this reads the frame on screen back instead.
 */
function shareDesktopPixels(): boolean {
  if (Deno.build.os !== "linux") return false;
  // CPU frames come by themselves; the next one is written.
  if (!zeroCopyWanted()) {
    desktopShmWriter.expectReader();
    return true;
  }
  const { heldTexture, heldWidth: width, heldHeight: height } = zeroCopy;
  if (heldTexture === 0) return false;
  const pixels = new Uint8Array(width * height * 4);
  readDmabufTexture(heldTexture, pixels);
  return desktopShmWriter.writeFrame(pixels, width, height, true);
}

/** On a CPU frame: return to zero-copy once the shm reader has been quiet a while. */
function maybeResumeZeroCopy(): void {
  if (!zeroCopy.suspended) return;
  const now = performance.now();
  if (desktopShmWriter.consumerActive()) {
    zeroCopy.shmReaderSeenAt = now;
    return;
  }
  if (now - zeroCopy.shmReaderSeenAt < ZERO_COPY_RESUME_AFTER_MS) return;
  zeroCopy.suspended = false;
  capLog.info("back to zero-copy capture");
  void registerFrameSink();
}

function isUsableDmabufFrame(frame: DmabufFrame): string | null {
  if (frame.fourcc !== DRM_FORMAT_ARGB8888 && frame.fourcc !== DRM_FORMAT_XRGB8888) {
    return `format ${frame.fourcc.toString(16)}`;
  }
  if (frame.modifier !== 0n) return `modifier ${frame.modifier.toString(16)}`;
  if (frame.width <= 0 || frame.height <= 0 || frame.width > 16384 || frame.height > 16384) {
    return `size ${frame.width}x${frame.height}`;
  }
  if (frame.offset !== 0 || frame.stride !== linearPitch(frame.width)) {
    return `layout offset ${frame.offset} pitch ${frame.stride} (GL expects ${linearPitch(frame.width)})`;
  }
  if (frame.buffer < 0n) return "unidentifiable buffer";
  return null;
}

/** Show one lent frame, giving back the one it replaces. */
function presentDmabufFrame(receiver: DmabufFrameReceiver, frame: DmabufFrame): void {
  const giveBack = () => {
    receiver.closeFd(frame.fd);
    receiver.release(frame);
  };
  if (desktopShmWriter.consumerActive()) {
    giveBack();
    leaveZeroCopy(null);
    return;
  }
  if (!anyNativeQuadActive() || !state.glManager) {
    giveBack();
    return;
  }
  const unusable = isUsableDmabufFrame(frame);
  if (unusable) {
    giveBack();
    leaveZeroCopy(`unusable capture buffer: ${unusable}`);
    return;
  }
  let imported = zeroCopy.textures.get(frame.buffer);
  if (imported && (imported.width !== frame.width || imported.height !== frame.height)) {
    releaseDmabufTexture(imported);
    zeroCopy.textures.delete(frame.buffer);
    imported = undefined;
  }
  if (imported) {
    receiver.closeFd(frame.fd);
  } else {
    // A renegotiated stream brings new buffers; forget the old ones (none of them is held).
    if (zeroCopy.textures.size >= 8) {
      for (const [buffer, entry] of zeroCopy.textures) {
        if (buffer === zeroCopy.held?.buffer) continue;
        releaseDmabufTexture(entry);
        zeroCopy.textures.delete(buffer);
      }
    }
    try {
      imported = importDmabufTexture(frame.fd, frame.width, frame.height);
    } catch (error) {
      receiver.release(frame);
      leaveZeroCopy(`import: ${error instanceof Error ? error.message : error}`);
      return;
    }
    zeroCopy.textures.set(frame.buffer, imported);
  }
  const previous = zeroCopy.held;
  zeroCopy.held = frame;
  zeroCopy.heldTexture = imported.texture;
  zeroCopy.heldWidth = frame.width;
  zeroCopy.heldHeight = frame.height;
  updateCaptureDimensions(frame.width, frame.height);
  // Draws from the frame into a slot and waits for the GPU, so the previous one is free too.
  publishDesktopFrame();
  if (previous && previous.sequence !== frame.sequence) receiver.release(previous);
  if (zeroCopy.heldTexture === 0) return; // publishing failed and turned zero-copy off
  state.textureReady = true;
  for (const entry of virtualOverlays.values()) {
    if (!shouldShowVirtualOverlay(entry)) continue;
    const err = setDesktopTexture(entry.handle);
    if (err !== OpenVR.OverlayError.VROverlayError_None) {
      log.error("SetOverlayTexture({entryId}): {error}", {
        entryId: entry.id,
        error: OpenVR.OverlayError[err] ?? err,
      });
    }
  }
  zeroCopy.framesPresented++;
  state.captureFramesPresented++;
}

async function zeroCopyLoop(receiver: DmabufFrameReceiver): Promise<void> {
  while (!receiver.closed) {
    let frame = await receiver.next();
    if (!frame) continue;
    // Present only the newest of a backlog.
    for (let newer = receiver.poll(); newer; newer = receiver.poll()) {
      receiver.closeFd(frame.fd);
      receiver.release(frame);
      frame = newer;
    }
    if (!state.isRunning || zeroCopy.receiver !== receiver || !zeroCopyWanted()) {
      receiver.closeFd(frame.fd);
      receiver.release(frame);
      continue;
    }
    presentDmabufFrame(receiver, frame);
  }
}

function closeZeroCopy(): void {
  zeroCopy.receiver?.close();
  zeroCopy.receiver = null;
}

/** Copy the finished desktop texture into the next shared slot; call after the cursor is drawn. */
function publishDesktopFrame(): void {
  sharedDesktop.retired?.destroy();
  sharedDesktop.retired = null;
  const glManager = state.glManager;
  if (Deno.build.os !== "linux" || sharedDesktop.unavailable !== null || !glManager) {
    sharedDesktop.current = 0n;
    return;
  }
  const fromCapture = zeroCopy.heldTexture !== 0;
  const { width, height } = fromCapture
    ? { width: zeroCopy.heldWidth, height: zeroCopy.heldHeight }
    : glManager.uploadedSize;
  if (width <= 0 || height <= 0) return;
  try {
    let pool = sharedDesktop.pool;
    if (pool && (pool.width !== width || pool.height !== height)) {
      sharedDesktop.retired = pool;
      pool = sharedDesktop.pool = null;
    }
    if (!pool) {
      pool = sharedDesktop.pool = createSharedDesktopPool(width, height);
      sharedDesktop.next = 0;
      capLog.info("desktop uses shared DMA-BUF textures ({width}x{height})", { width, height });
    }
    const slot = pool.slots[sharedDesktop.next];
    if (fromCapture) {
      // The capture buffer is the compositor's: the cursor goes into our slot, not into it.
      if (!glManager.copyTextureTo(slot.fbo, zeroCopy.heldTexture, width, height)) {
        throw new Error("GL copy of the capture buffer into the shared slot failed");
      }
      drawCursorIntoSlot(slot.fbo, width, height);
    } else if (!glManager.blitTextureTo(slot.fbo)) {
      throw new Error("GL blit into the shared slot failed");
    }
    sharedDesktop.presenter!.finishFence();
    sharedDesktop.current = slot.sharedHandle;
    sharedDesktop.next = (sharedDesktop.next + 1) % pool.slots.length;
  } catch (error) {
    sharedDesktop.unavailable = error instanceof Error ? error.message : String(error);
    sharedDesktop.current = 0n;
    if (fromCapture) leaveZeroCopy(`shared slot: ${sharedDesktop.unavailable}`);
    capLog.error("shared desktop textures unavailable, using the GL texture: {reason}", {
      reason: sharedDesktop.unavailable,
    });
  }
}

/**
 * Zero-copy capture (Windows): `screen-streamer` runs WGC per monitor onto a shared D3D11 canvas
 * (`D3D11_RESOURCE_MISC_SHARED`) and sends `DXGI_FRAME` notifications with the DXGI shared handle.
 * OpenVR imports it directly via `TextureType_DXGISharedHandle` with zero CPU pixel copies.
 */
const dxgiZeroCopy = {
  enabled: Deno.build.os === "windows" && Deno.env.get("PETPLAY_WINDOWS_DXGI_CAPTURE") !== "0",
  adapterIndex: null as number | null,
  handle: 0n,
  textureStructPtr: null as Deno.PointerValue<OpenVR.Texture> | null,
  textureStructBuf: null as DataView | null,
  framesPresented: 0,
};

function applyVirtualOverlayBounds(entry: VirtualOverlay): void {
  if (!state.overlayClass) return;
  const [boundsPtr] = createStruct<OpenVR.TextureBounds>(
    withOverlayFlipY(textureBoundsForCrop(entry.crop)),
    OpenVR.TextureBoundsStruct,
  );
  state.overlayClass.SetOverlayTextureBounds(entry.handle, boundsPtr);
}

function delegatingToRenderOwner(): boolean {
  return Boolean(
    state.renderOwnerActor && state.renderOwnerNativePanels && dxgiZeroCopy.enabled &&
      dxgiZeroCopy.handle !== 0n,
  );
}

function hideLocalVirtualOverlays(): void {
  if (!state.overlayClass) return;
  for (const entry of virtualOverlays.values()) {
    try {
      state.overlayClass.HideOverlay(entry.handle);
    } catch {
      // Ignore overlay hide races.
    }
  }
}

function publishDxgiToRenderOwner(sharedHandle: bigint, width: number, height: number): void {
  if (!state.renderOwnerActor) return;
  try {
    PostMan.PostMessage({
      target: state.renderOwnerActor,
      type: "PUBLISH_DISPLAY_TEXTURE",
      payload: {
        sourceId: "desktop",
        dxgiSharedHandle: sharedHandle.toString(),
        width,
        height,
      },
    });
  } catch {
    // Render owner may be restarting.
  }
}

function presentDxgiFrame(sharedHandle: bigint, width: number, height: number): void {
  const handleChanged = dxgiZeroCopy.handle !== sharedHandle || dxgiZeroCopy.textureStructPtr == null;
  if (handleChanged) {
    const [ptr, buf] = createStruct<OpenVR.Texture>(
      {
        handle: sharedHandle as unknown as Deno.PointerValue<unknown>,
        eType: OpenVR.TextureType.TextureType_DXGISharedHandle,
        eColorSpace: OpenVR.ColorSpace.ColorSpace_Auto,
      },
      OpenVR.TextureStruct,
    );
    dxgiZeroCopy.handle = sharedHandle;
    dxgiZeroCopy.textureStructPtr = ptr;
    dxgiZeroCopy.textureStructBuf = buf;
    capLog.info("Windows DXGI zero-copy active ({width}x{height}, handle={handle})", {
      width,
      height,
      handle: sharedHandle.toString(),
    });
    if (!delegatingToRenderOwner()) {
      for (const entry of virtualOverlays.values()) applyVirtualOverlayBounds(entry);
    }
  }
  updateCaptureDimensions(width, height);
  state.textureReady = true;
  if (!state.isRunning) return;
  if (delegatingToRenderOwner()) {
    if (handleChanged) hideLocalVirtualOverlays();
    publishDxgiToRenderOwner(sharedHandle, width, height);
    dxgiZeroCopy.framesPresented++;
    state.captureFramesPresented++;
    return;
  }
  if (!anyNativeQuadActive()) return;
  for (const entry of virtualOverlays.values()) {
    if (!shouldShowVirtualOverlay(entry)) continue;
    const err = setDesktopTexture(entry.handle);
    if (err !== OpenVR.OverlayError.VROverlayError_None) {
      log.error("SetOverlayTexture DXGI({entryId}): {error}", {
        entryId: entry.id,
        error: OpenVR.OverlayError[err] ?? err,
      });
    }
  }
  dxgiZeroCopy.framesPresented++;
  state.captureFramesPresented++;
}

/** Show the latest desktop frame on one overlay: DXGI shared handle, Linux DMA-BUF, else GL. */
function setDesktopTexture(handle: bigint): number {
  if (dxgiZeroCopy.textureStructPtr != null && state.overlayClass) {
    return state.overlayClass.SetOverlayTexture(handle, dxgiZeroCopy.textureStructPtr);
  }
  if (sharedDesktop.current !== 0n && sharedDesktop.presenter) {
    return sharedDesktop.presenter.bindDmabufOverlay(handle, sharedDesktop.current);
  }
  if (!state.overlayClass || !state.textureStructPtr) {
    return OpenVR.OverlayError.VROverlayError_InvalidHandle;
  }
  return state.overlayClass.SetOverlayTexture(handle, state.textureStructPtr);
}

/** Free the shared slots; the overlays showing them must already be cleared or destroyed. */
function releaseSharedDesktop(): void {
  sharedDesktop.retired?.destroy();
  sharedDesktop.pool?.destroy();
  sharedDesktop.retired = null;
  sharedDesktop.pool = null;
  sharedDesktop.current = 0n;
  sharedDesktop.unavailable = null;
}

/**
 * Blend our cursor into the shared desktop texture, the way Desktop+ does it
 * (DrawMouseToOverlayTex). Because every virtual display samples this one
 * texture through its own crop, the cursor automatically shows up on whichever
 * display contains it, with no per-overlay bookkeeping.
 */
/**
 * Off: the laser's own cursor dot (a native quad riding the ray) marks the spot, and a second,
 * smaller dot drawn into the picture only doubled it. Left in place to turn back on.
 */
const COMPOSITE_CURSOR = false;

function drawCursorIntoFrame(): void {
  if (!COMPOSITE_CURSOR) return;
  // Zero-copy frames get the cursor in their shared slot (`drawCursorIntoSlot`).
  if (zeroCopy.heldTexture !== 0) return;
  if (!anyNativeQuadActive()) return;
  const position = state.cursorWorkspacePosition;
  if (!position || !state.glManager) return;
  if (state.captureFrameWidth <= 0 || state.captureFrameHeight <= 0) return;
  const framePixelX = position.x * state.captureFrameWidth;
  const framePixelY = position.y * state.captureFrameHeight;
  state.glManager.compositeCursor(framePixelX, framePixelY, CURSOR_DRAW_SIZE_PX);
  state.cursorDiagnostics = {
    workspace: [position.x, position.y],
    framePixels: [framePixelX, framePixelY],
  };
}

function drawCursorIntoSlot(fbo: number, width: number, height: number): void {
  if (!COMPOSITE_CURSOR) return;
  const position = state.cursorWorkspacePosition;
  if (!position || !state.glManager) return;
  const framePixelX = position.x * width;
  const framePixelY = position.y * height;
  state.glManager.compositeCursorInto(fbo, width, height, framePixelX, framePixelY, CURSOR_DRAW_SIZE_PX);
  state.cursorDiagnostics = {
    workspace: [position.x, position.y],
    framePixels: [framePixelX, framePixelY],
  };
}

function syncVirtualDisplay(sync: SyncVirtualDisplayPayload): void {
  if (delegatingToRenderOwner()) {
    hideLocalVirtualOverlays();
    return;
  }
  const overlay = state.overlayClass!;
  let entry = virtualOverlays.get(sync.id);
  if (!entry) {
    const handle = sync.id === "display-1" && state.overlayHandle !== 0n
      ? state.overlayHandle
      : createVirtualOverlayHandle(sync);
    entry = { ...sync, handle };
    virtualOverlays.set(sync.id, entry);
    console.log(
      `[displayOverlayHost] virtual overlay ${sync.id} handle=${handle} crop=${
        JSON.stringify(sync.crop)
      }`,
    );
    overlay.SetOverlayInputMethod(
      handle,
      OpenVR.OverlayInputMethod.VROverlayInputMethod_Mouse,
    );
  } else {
    const cropChanged = JSON.stringify(entry.crop) !== JSON.stringify(sync.crop);
    Object.assign(entry, sync);
    if (cropChanged) {
      console.log(
        `[displayOverlayHost] virtual overlay ${sync.id} crop updated=${JSON.stringify(sync.crop)}`,
      );
    }
  }
  overlay.SetOverlayWidthInMeters(entry.handle, sync.widthMeters);
  const alpha = sync.opacity ?? 1;
  if (entry.appliedAlpha !== alpha) {
    setOverlayAlphaLogged(entry.handle, alpha, entry.id);
    entry.appliedAlpha = alpha;
  }
  const curvature = sync.curvature ?? 0;
  if (entry.appliedCurvature !== curvature) {
    setOverlayCurvatureLogged(entry.handle, curvature, entry.id);
    entry.appliedCurvature = curvature;
  }
  // TextureBounds already establishes the visible crop geometry in SteamVR.
  // Keep square texels; changing this stretches the monitor vertically.
  const aspectError = overlay.SetOverlayTexelAspect(entry.handle, 1);
  if (aspectError !== OpenVR.OverlayError.VROverlayError_None) {
    log.warning("SetOverlayTexelAspect({entryId}): {error}", {
      entryId: entry.id,
      error: OpenVR.OverlayError[aspectError] ?? aspectError,
    });
  }
  setVirtualOverlayMouseScale(entry);
  const carryKey = entry.handle === state.overlayHandle ? "__main__" : entry.id;
  poseDriver.sync(carryKey, entry.handle, sync);
  const [boundsPtr] = createStruct<OpenVR.TextureBounds>(
    withOverlayFlipY(textureBoundsForCrop(sync.crop)),
    OpenVR.TextureBoundsStruct,
  );
  overlay.SetOverlayTextureBounds(entry.handle, boundsPtr);
  if (state.textureReady && state.textureStructPtr) setDesktopTexture(entry.handle);
  if (shouldShowVirtualOverlay(entry)) overlay.ShowOverlay(entry.handle);
  else overlay.HideOverlay(entry.handle);
}

function setOverlayAlphaLogged(handle: bigint, alpha: number, label: string): void {
  const err = state.overlayClass?.SetOverlayAlpha(handle, alpha);
  if (err != null && err !== OpenVR.OverlayError.VROverlayError_None) {
    log.warning("SetOverlayAlpha({label}): {error}", {
      label,
      error: OpenVR.OverlayError[err] ?? err,
    });
  }
}

function setOverlayCurvatureLogged(handle: bigint, curvature: number, label: string): void {
  const err = state.overlayClass?.SetOverlayCurvature(handle, curvature);
  if (err != null && err !== OpenVR.OverlayError.VROverlayError_None) {
    log.warning("SetOverlayCurvature({label}): {error}", {
      label,
      error: OpenVR.OverlayError[err] ?? err,
    });
  }
}

function setVirtualOverlayMouseScale(entry: VirtualOverlay): void {
  if (!state.overlayClass) return;
  const [mouseScalePtr] = createStruct<OpenVR.HmdVector2>(
    {
      v: [
        Math.max(1, state.captureFrameWidth * entry.crop.width),
        Math.max(1, state.captureFrameHeight * entry.crop.height),
      ],
    },
    OpenVR.HmdVector2Struct,
  );
  const error = state.overlayClass.SetOverlayMouseScale(entry.handle, mouseScalePtr);
  if (error !== OpenVR.OverlayError.VROverlayError_None) {
    log.warning("SetOverlayMouseScale({entryId}): {error}", {
      entryId: entry.id,
      error: OpenVR.OverlayError[error] ?? error,
    });
  }
}

function updateCaptureDimensions(width: number, height: number): void {
  if (width === state.captureFrameWidth && height === state.captureFrameHeight) return;
  state.captureFrameWidth = width;
  state.captureFrameHeight = height;
  for (const entry of virtualOverlays.values()) setVirtualOverlayMouseScale(entry);
}

/** The config the running desktop overlay was started with (JSON), or null. */
let runningConfigKey: string | null = null;

/**
 * Tears the desktop overlay down. `reason` is printed: a teardown recreates the GL context and
 * overlays, and doing that while vrcompositor still uses the old textures has crashed it.
 */
async function stopDesktopOverlay(
  reason: string,
  options?: { teardownGl?: boolean },
): Promise<void> {
  if (state.isRunning || state.glManager || state.overlayHandle) {
    console.log(`[displayOverlayHost] stopping the desktop overlay: ${reason}`);
  }
  runningConfigKey = null;
  state.isRunning = false;
  state.lastStartError = null;
  state.textureReady = false;
  if (state.renderOwnerActor) {
    try {
      PostMan.PostMessage({
        target: state.renderOwnerActor,
        type: "REMOVE_DISPLAY_TEXTURE",
        payload: { sourceId: "desktop" },
      });
    } catch {
      // Render owner may already be shut down.
    }
  }

  for (const timer of virtualOverlayRemovalTimers.values()) clearTimeout(timer);
  virtualOverlayRemovalTimers.clear();

  // SteamVR imports the submitted OpenGL texture asynchronously. Detach and
  // destroy every overlay before deleting the GL texture; deleting it first
  // can leave vrcompositor importing a stale RADV image.
  if (state.overlayClass) {
    const handles = new Set([...virtualOverlays.values()].map((entry) => entry.handle));
    if (state.overlayHandle) handles.add(state.overlayHandle);
    for (const handle of handles) {
      try {
        state.overlayClass.HideOverlay(handle);
      } catch {
        // Ignore shutdown races.
      }
      try {
        state.overlayClass.ClearOverlayTexture(handle);
      } catch {
        // Ignore shutdown races.
      }
    }
    // Give the compositor time to release imported GL images before their owning context and
    // texture names disappear. It imports asynchronously, and one frame boundary was not always
    // enough: vrcompositor crashed in RADV (VK_ERROR_UNKNOWN, then a segfault) right after
    // back-to-back restarts.
    for (let frame = 0; frame < 2; frame++) {
      try {
        state.overlayClass.WaitFrameSync(100);
      } catch {
        // SteamVR may already be stopping.
      }
    }
    for (const handle of handles) {
      try {
        state.overlayClass.DestroyOverlay(handle);
      } catch {
        // Ignore shutdown races.
      }
    }
    if (state.glManager) await wait(100);
  }

  if (state.glManager && options?.teardownGl) {
    releaseZeroCopyFrames();
    releaseSharedDesktop();
    try {
      state.glManager.cleanup();
    } catch (error) {
      log.warning("gl cleanup failed: {error}", { error });
    }
    state.glManager = null;
  }

  virtualOverlays.clear();

  state.overlayHandle = 0n;
  state.cursorWorkspacePosition = null;
  state.cursorDiagnostics = null;
  state.cursorInputSequence = 0;
  state.textureStructPtr = null;
  state.lastWidthMeters = -1;
  state.lastHmd = null;
  state.lastAlpha = -1;
  state.lastCurvature = -1;
  state.visible = false;
}

async function stopDisplayOverlayHost(): Promise<void> {
  clearDeferredStartRetry();
  state.lastStartConfig = null;
  await stopDesktopOverlay("host stopping", { teardownGl: true });
  const receiver = state.frameReceiver;
  state.frameReceiver = null;
  if (receiver && state.desktopSource) {
    await Promise.race([
      PostMan.PostMessage({
        target: state.desktopSource,
        type: "REMOVEFRAMESINK",
        payload: { port: receiver.port },
      }, true).catch(() => {}),
      wait(2_000),
    ]);
  }
  receiver?.dispose();
}

async function startDesktopWithRetry(config: StartDesktopPayload): Promise<void> {
  if (state.shuttingDown) return;
  if (state.isStarting) {
    log.debug("STARTDESKTOP ignored (already starting)");
    return;
  }
  // Already running as asked: keep it. A restart only recreates the GL context and overlays.
  const configKey = JSON.stringify(config);
  if (state.isRunning && (captureOnly || state.overlayHandle) && runningConfigKey === configKey) {
    console.log("[displayOverlayHost] desktop overlay already running with this config; kept");
    return;
  }
  state.isStarting = true;

  try {
    if (state.isRunning || state.glManager || state.overlayHandle) {
      await stopDesktopOverlay(
        runningConfigKey === null ? "restart requested" : "restart with a changed config",
      );
      await wait(120);
    }

    let lastError: unknown = null;
    for (let attempt = 1; attempt <= START_DESKTOP_MAX_ATTEMPTS; attempt++) {
      if (state.shuttingDown) return;
      try {
        await startDesktopOpenVrOverlay(config);
        if (state.shuttingDown) {
          await stopDesktopOverlay("host stopping during startup");
          return;
        }
        runningConfigKey = configKey;
        clearDeferredStartRetry();
        return;
      } catch (error) {
        lastError = error;
        await stopDesktopOverlay(
          `start attempt ${attempt} failed: ${error instanceof Error ? error.message : error}`,
        );
        if (attempt < START_DESKTOP_MAX_ATTEMPTS) {
          log.warning("STARTDESKTOP attempt {attempt} failed, retrying: {error}", {
            attempt,
            error: error instanceof Error ? error.message : String(error),
          });
          await wait(START_DESKTOP_RETRY_WAIT_MS * attempt);
          continue;
        }
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  } catch (error) {
    state.lastStartError = error instanceof Error ? error.message : String(error);
    log.error("STARTDESKTOP failed: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
    scheduleDeferredStartRetry(config);
  } finally {
    state.isStarting = false;
  }
}

function clearDeferredStartRetry(): void {
  if (state.restartTimerId != null) {
    clearTimeout(state.restartTimerId);
    state.restartTimerId = null;
  }
}

function scheduleDeferredStartRetry(config: StartDesktopPayload): void {
  // Called by the failed start's catch, before its finally clears isStarting.
  if (state.restartTimerId != null || state.isRunning || state.shuttingDown) {
    return;
  }
  state.restartTimerId = setTimeout(() => {
    state.restartTimerId = null;
    if ((!captureOnly && !state.overlayClass) || state.shuttingDown) {
      return;
    }
    const retryConfig = state.lastStartConfig ?? config;
    void startDesktopWithRetry(retryConfig);
  }, START_DESKTOP_DEFERRED_RETRY_MS);
  log.info("scheduled deferred STARTDESKTOP retry");
}

function createTextureFromScreenshot(pixels: Uint8Array, width: number, height: number): void {
  desktopShmWriter.writeFrame(pixels, width, height);
  if (!anyNativeQuadActive()) return;
  if (!state.glManager) throw new Error("glManager is null");
  state.glManager.createTextureFromBgraScreenshot(pixels, width, height);
}

function isUploadableBgraFrame(pixels: Uint8Array, width: number, height: number): boolean {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 &&
    pixels.byteLength >= width * height * 4;
}

async function deskCapLoop() {
  const maxFrames = state.captureFrames;
  const continuous = maxFrames === 0;
  let frameCount = 0;
  let lastFrame: CapturedFrame | null = null;
  let nextPresentAt = 0;
  while (state.isRunning && (continuous || frameCount < maxFrames)) {
    // The receiver outlives helpers: desktopSource restarts a lost capture, and one that never
    // captured waits until the user opens the desktop again (registerFrameSink).
    const receiver = state.frameReceiver;
    if (!receiver) {
      await wait(250);
      continue;
    }
    const frame: CapturedFrame | null = await receiver.nextFrame(lastFrame, 1_000);
    if (!frame) {
      continue;
    }
    const now = performance.now();
    if (now < nextPresentAt) {
      await wait(Math.max(1, nextPresentAt - now));
      continue;
    }
    lastFrame = frame;
    if (!isUploadableBgraFrame(frame.data, frame.width, frame.height)) {
      capLog.error("skipped invalid capture frame {width}x{height} ({bytes} bytes)", {
        width: frame.width,
        height: frame.height,
        bytes: frame.data.byteLength,
      });
      continue;
    }
    frameCount++;
    maybeResumeZeroCopy();
    if (zeroCopy.heldTexture !== 0) continue; // zero-copy frames are on screen
    updateCaptureDimensions(frame.width, frame.height);
    createTextureFromScreenshot(frame.data, frame.width, frame.height);
    if (anyNativeQuadActive()) {
      drawCursorIntoFrame();
      publishDesktopFrame();
      state.textureReady = true;
      for (const entry of virtualOverlays.values()) {
        if (!shouldShowVirtualOverlay(entry)) continue;
        const err = setDesktopTexture(entry.handle);
        if (err !== OpenVR.OverlayError.VROverlayError_None) {
          log.error("SetOverlayTexture({entryId}): {error}", {
            entryId: entry.id,
            error: OpenVR.OverlayError[err] ?? err,
          });
        }
      }
    }
    state.captureFramesPresented++;
    nextPresentAt = performance.now() + 1000 / state.captureFps;
  }
  if (!continuous) {
    state.isRunning = false;
  }
  capLog.info("screen capture loop ended (frames: {frameCount})", { frameCount });
}

async function startScreenCapture(config: StartDesktopPayload): Promise<void> {
  await registerFrameSink();
  void deskCapLoop().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    capLog.error("screen capture loop failed: {message}", { message });
    void stopDesktopOverlay(`screen capture loop failed: ${message}`).then(() => {
      state.lastStartError = message;
      scheduleDeferredStartRetry(config);
    });
  });
}

async function startDesktopOpenVrOverlay(config: StartDesktopPayload) {
  const overlay = state.overlayClass as OpenVR.IVROverlay;
  const overlayKey = config.overlayKey;
  const name = config.displayName;
  const widthM = config.initialWidthMeters ?? 0.5 * (16 / 9);

  state.isRunning = true;
  state.captureFrames = config.captureFrameLimit ?? 0;
  state.captureFps = clampCaptureFps(config.captureFps);
  state.captureFramesPresented = 0;
  state.textureReady = false;
  state.lastWidthMeters = -1;
  state.lastHmd = null;
  state.lastAlpha = -1;
  state.lastCurvature = -1;

  if (captureOnly) {
    state.visible = true;
    if (config.runScreenCapture) await startScreenCapture(config);
    log.info("desktop capture started for the OpenXR renderer");
    return;
  }

  await initGl(overlayKey);
  const createHandlePtr = P.BigUint64P<OpenVR.OverlayHandle>();
  let err = overlay.CreateOverlay(overlayKey, name, createHandlePtr);
  let overlayHandle: bigint;
  if (err === OpenVR.OverlayError.VROverlayError_None) {
    overlayHandle = new Deno.UnsafePointerView(createHandlePtr).getBigUint64();
  } else if (err === OpenVR.OverlayError.VROverlayError_KeyInUse) {
    const findPtr = P.BigUint64P<OpenVR.OverlayHandle>();
    const fErr = overlay.FindOverlay(overlayKey, findPtr);
    if (fErr !== OpenVR.OverlayError.VROverlayError_None) {
      throw new Error(`FindOverlay(${overlayKey}): ${OpenVR.OverlayError[fErr]}`);
    }
    const staleHandle = new Deno.UnsafePointerView(findPtr).getBigUint64();
    try {
      overlay.HideOverlay(staleHandle);
    } catch {
      // A stale overlay may already be hidden or detached.
    }
    const destroyErr = overlay.DestroyOverlay(staleHandle);
    if (destroyErr !== OpenVR.OverlayError.VROverlayError_None) {
      throw new Error(`Destroy stale overlay (${overlayKey}): ${OpenVR.OverlayError[destroyErr]}`);
    }
    err = overlay.CreateOverlay(overlayKey, name, createHandlePtr);
    if (err !== OpenVR.OverlayError.VROverlayError_None) {
      throw new Error(`RecreateOverlay: ${OpenVR.OverlayError[err]}`);
    }
    overlayHandle = new Deno.UnsafePointerView(createHandlePtr).getBigUint64();
    log.info("replaced stale overlay key {overlayKey}", { overlayKey });
  } else {
    throw new Error(`CreateOverlay: ${OpenVR.OverlayError[err]}`);
  }
  state.overlayHandle = overlayHandle;
  setTintedOverlayColor(overlay, overlayHandle);

  overlay.SetOverlayWidthInMeters(overlayHandle, widthM);
  // Windows.Graphics.Capture is top-down. Flip sampling in OpenVR instead of
  // copying/flipping the entire desktop frame on the CPU before every upload.
  const bounds = config.runScreenCapture
    ? { uMin: 0, uMax: 1, vMin: 1, vMax: 0 }
    : { uMin: 0, uMax: 1, vMin: 0, vMax: 1 };
  const [boundsPtr, _] = createStruct<OpenVR.TextureBounds>(
    withOverlayFlipY(bounds),
    OpenVR.TextureBoundsStruct,
  );
  overlay.SetOverlayTextureBounds(overlayHandle, boundsPtr);

  const idTransform: OpenVR.HmdMatrix34 = {
    m: [
      [1, 0, 0, 0],
      [0, 1, 0, 1],
      [0, 0, 1, -2.5],
    ],
  };
  setTransformSafe(idTransform);

  if (config.enableMouseInput !== false) {
    const im = overlay.SetOverlayInputMethod(
      overlayHandle,
      OpenVR.OverlayInputMethod.VROverlayInputMethod_Mouse,
    );
    if (im !== OpenVR.OverlayError.VROverlayError_None) {
      log.warning("SetOverlayInputMethod: {error}", {
        error: OpenVR.OverlayError[im] ?? im,
      });
    }
  }

  // The primary handle stays hidden until the scene syncs `display-1` onto it.
  // Showing it here put an uncropped copy of the whole capture in front of the
  // user whenever the layout's displays had other ids (one per monitor).
  state.visible = true;

  const texture = state.glManager!.getTexture();
  if (!texture) throw new Error("texture is null");
  const textureData: OpenVR.Texture = {
    handle: BigInt(texture[0]) as unknown as Deno.PointerValue<unknown>,
    eType: OpenVR.TextureType.TextureType_OpenGL,
    eColorSpace: OpenVR.ColorSpace.ColorSpace_Auto,
  };
  const [textureStructPtr] = createStruct<OpenVR.Texture>(textureData, OpenVR.TextureStruct);
  state.textureStructPtr = textureStructPtr;

  for (const sync of pendingVirtualDisplays.values()) syncVirtualDisplay(sync);

  if (config.runScreenCapture) {
    await startScreenCapture(config);
  } else {
    log.info("overlay up without local capture; use SETFRAMEDATA for texture");
  }

  log.info("desktop overlay started key={overlayKey} handle={overlayHandle}", {
    overlayKey,
    overlayHandle,
  });
}

globalThis.addEventListener("unload", async () => {
  state.isRunning = false;
  state.frameReceiver?.dispose();
  state.frameReceiver = null;
  closeZeroCopy();
});
