import type { RemoteMediaRequest } from "./remoteMediaOverlay.ts";
import { actorState, PostMan, System } from "../submodules/stageforge/mod.ts";
import { wait } from "../classes/utils.ts";
import { clampCaptureFps } from "../classes/ScreenCapturer/scclass.ts";
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import { getPetplayLogger, initLogging } from "../classes/logging.ts";

initLogging({ actor: "main" });
const log = getPetplayLogger("main");
const supLog = getPetplayLogger(["main", "supervisor"]);
import { type ActorId, resolveActorId } from "../submodules/stageforge/src/lib/types.ts";
import { multiplyMatrix } from "../classes/matrixutils.ts";
import { MainStdinHandler } from "../classes/mainStdinHandler.ts";
import { OverlayRenderMode } from "./webxr.ts";
import type { api as openVrApi } from "./OpenVR.ts";
import { requestProcessExit } from "../classes/processExitRequest.ts";
import { getSetting, loadSettings } from "../classes/settings.ts";
import { OPENVR_REATTACH_ARG } from "../classes/steamVrProcess.ts";

const state = actorState({
  name: "main",
  ivroverlay: null as null | bigint,
  origin: null as null | ActorId,
  overlays: [] as string[],
  inputstate: null as actionData | null,
});

const WEBXR_RENDER_HEIGHT = 40;
const WEBXR_RENDER_WIDTH = WEBXR_RENDER_HEIGHT * 2;
/** Raylib ghost only: `WebXRHost` skips WebGPU XR scene draws. Use `"both"` to compare to the live layer. */
const WEBXR_OVERLAY_MODE = "raylib" as OverlayRenderMode;

function isEnabledArg(name: string): boolean {
  const raw = Deno.args.find((a) => a === name || a.startsWith(`${name}=`));
  if (raw == null) {
    return false;
  }
  const v = raw.split("=", 2)[1]?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

function getNoOpenVrEnabled(): boolean {
  return isEnabledArg("--novr");
}

function getDesktopControlEnabled(): boolean {
  return Deno.args.includes("--desktop");
}

/**
 * Spawns the agent REPL actor in every launch mode, so a dev/tooling run can be driven over HTTP
 * without also starting the desktop-control window (`--desktop` implies it as before).
 * See `utils/overlay-perf.ts`.
 */
function getAgentReplEnabled(): boolean {
  return Deno.args.includes("--agent-repl");
}

function getScreenCaptureFps(): number {
  const raw = Deno.args
    .find((a) => a.startsWith("--screen-capture-fps="))
    ?.split("=", 2)[1];
  return clampCaptureFps(raw == null ? undefined : Number(raw));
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

function getRaylibOpenVrPacedRaythreeEnabled(): boolean {
  const raw = Deno.args.find((a) => a.startsWith("--webxr-raylib-openvr-paced-raythree"));
  if (raw == null) {
    return WEBXR_OVERLAY_MODE === "raylib";
  }
  const v = raw.split("=", 2)[1]?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

const stdinHandler = new MainStdinHandler({
  spawnOverlay: (name) => {
    void spawnOverlay(name);
  },
  inspect: () => {
    console.log(state.addressBook);
  },
  logInput: (input) => {
    log.debug("stdin: {input}", { input });
  },
});

new PostMan(
  state,
  {
    MAIN: (_payload: string) => {
      PostMan.setTopic("muffin");
      void main().catch((error) => {
        console.error("[petplay boot] startup failed:", error);
        throw error;
      });
    },
    STDIN: (payload: string) => {
      stdinHandler.handle(payload);
    },
    __SHUTDOWN__: (_payload: unknown) => {
      // Stop the supervision loop before dependants are torn down around it.
      supervisor.running = false;
    },
    /** Host teardown announces itself before it starts shutting actors down. */
    PREPARESHUTDOWN: async (_payload: unknown) => {
      await stopRemoteMedia().catch((error) => console.warn("[remote-media] shutdown", error));
      supervisor.running = false;
      await Promise.race([supervisor.idle ?? Promise.resolve(), wait(3_000)]);
      return true;
    },
    /**
     * Ordered SteamVR detach on demand (REPL / tooling). `openvr.RELEASE` is not
     * safe to send directly while actors hold its interfaces — the supervisor
     * stops them first.
     */
    DETACHOPENVR: async (_payload: unknown) => {
      if (supervisedActors == null) {
        return getSupervisorHealth();
      }
      if (supervisor.attachment != null) {
        supervisor.requestDetach = true;
        return { requested: true, phase: supervisor.phase };
      }
      await callActor<OpenVrStatus>(supervisedActors.ivr, "RELEASE").catch((error) => {
        supLog.warning("RELEASE failed: {error}", { error: messageOf(error) });
      });
      return getSupervisorHealth();
    },
    __HEALTH__: (_payload: unknown) => {
      return getSupervisorHealth();
    },
    SETRENDEROWNER: (renderer: ActorId | null) => {
      clientActors.renderer = renderer ?? null;
      registerClientActors();
    },
    /** Actor ids by name, for mods (`Mod.loadInto`) and tools. */
    GETACTORREGISTRY: (_payload: unknown) => clientActorRegistry(),
    /**
     * The sender hears `STEAMVR { attached }` when SteamVR attaches or detaches, until it leaves
     * (`markdown/petplay-modloader/vrchat-actors-design.md`, feature 4). Answers the current state,
     * and whether the desktop view controls VRChat's camera without SteamVR.
     */
    WATCHSTEAMVR: (_payload: unknown, message: { address: { fm: string } }) => {
      const watcher = message.address.fm as ActorId;
      steamVrWatchers.add(watcher);
      state.addressBook.add(watcher);
      return {
        attached: supervisor.phase === "attached",
        desktopControl: getDesktopControlEnabled(),
      };
    },
    __CONTACTREMOVED__: (contact: ActorId) => {
      steamVrWatchers.delete(contact);
    },
    GETSUPERVISORSTATUS: (_payload: unknown) => {
      return getSupervisorHealth();
    },
    /** Native GPU receiver; one opt-in stream in a process-owned OpenVR overlay. */
    STARTREMOTEMEDIA: async (payload: RemoteMediaRequest) => startRemoteMedia(payload),
    STOPREMOTEMEDIA: async () => stopRemoteMedia(),
    REMOTEMEDIASTATUS: async () =>
      remoteMediaActor ? await callActor(remoteMediaActor, "__HEALTH__") : { running: false },
    /** Desktop view actor: started by the client CLI, not by a client process. */
    STARTDESKTOPCONTROL: async (_payload: unknown) => {
      return await startDesktopView();
    },
    STOPDESKTOPCONTROL: async (_payload: unknown) => {
      return await stopDesktopView();
    },
    DESKTOPCONTROLSTATUS: async (_payload: unknown) => {
      return await getDesktopViewStatus();
    },
    /** Decoupled desktop view: renders this scene's IR in its own window process. */
    STARTDESKTOPVIEW: async (payload: DecoupledViewPayload | null) => {
      return await startDecoupledDesktopView(payload);
    },
    STOPDESKTOPVIEW: async (_payload: unknown) => {
      return await stopDecoupledDesktopView();
    },
    DESKTOPVIEWSTATUS: async (_payload: unknown) => {
      return await getDecoupledDesktopViewStatus();
    },
    /** VRChat camera layer: a transparent window rendered from the calibrated VRC camera. */
    STARTVRCCAMERAVIEW: async (payload: VrcCameraViewPayload | null) => {
      return await startVrcCameraView(payload);
    },
    STOPVRCCAMERAVIEW: async (_payload: unknown) => {
      return await stopVrcCameraView();
    },
    VRCCAMERAVIEWSTATUS: async (_payload: unknown) => {
      return await getVrcCameraViewStatus();
    },
    /** VRChat depth intake: captures VRChat's window and decodes the debug avatar's block. */
    STARTVRCDEPTH: async (payload: { grid?: number } | null) => {
      return await startVrcDepth(payload);
    },
    STOPVRCDEPTH: async (_payload: unknown) => {
      return await stopVrcDepth();
    },
    VRCDEPTHSTATUS: async (_payload: unknown) => {
      return await getVrcDepthStatus();
    },
  } as const,
);

async function main() {
  const startTime = performance.now();
  const novr = getNoOpenVrEnabled();
  log.info("main actor started (novr={novr})", { novr });
  if (novr) {
    await createNoOpenVrScene();
  } else {
    await createSupervisedScene();
  }
  const endTime = performance.now();
  const timeElapsed = Math.round(endTime - startTime);
  log.info("scene created in {elapsedMs} ms", { elapsedMs: timeElapsed });
}

/**
 * SteamVR-facing actors. They exist only while the runtime is attached, so
 * every one of them is created on attach and shut down on detach.
 */
type OpenVrAttachment = {
  hmd: ActorId;
  origin: ActorId;
  displayOverlayHost: ActorId;
  attachedAt: number;
  /** `webxr` uploaded frames at attach: distinguishes a stalled pump from a fresh one. */
  uploadedFramesAtAttach: number;
};

type SupervisedSceneActors = {
  ivr: ActorId;
  wristMenu: ActorId;
  webxr: ActorId;
  agentRepl: ActorId;
  /** This machine's desktop input injector (`rdp/desktopInput.ts`); needs no OpenVR. */
  desktopInput: ActorId;
  /** This machine's desktop capture (`rdp/desktopSource.ts`); the overlay host's frames. */
  desktopSource: ActorId;
  /** VRChat instance peer discovery + TOFU identity (`petplay/vrcPeers.ts`). */
  vrcPeers: ActorId;
  desktopControlEnabled: boolean;
};

type OpenVrPointers = {
  system: number | bigint;
  overlay: number | bigint;
  input: number | bigint;
  renderModels: number | bigint;
  resources: number | bigint | null;
  compositor: number | bigint | null;
  chaperoneSetup: number | bigint | null;
};

type OpenVrStatus = {
  ready: boolean;
  runtimeQuit: boolean;
  initError: string | null;
  initAttempts: number;
};

type WebXrOverlayStatus = {
  uploadedFrames?: number;
  raylib?: { expected?: boolean; overlayReady?: boolean; running?: boolean; stopping?: boolean };
};

const OPENVR_DETACHED_POLL_MS = 3_000;
const OPENVR_ATTACHED_POLL_MS = 1_000;
const OPENVR_CALL_TIMEOUT_MS = 5_000;
const OPENVR_HEALTH_TIMEOUT_MS = 1_500;
/**
 * How long a watched SteamVR-facing actor must stay unresponsive before it counts as stopped. A
 * hot reload (snapshot, shutdown, re-create, restore) can miss one health check, and on its own
 * that exited the whole server.
 */
const OPENVR_ACTOR_STOPPED_GRACE_MS = 6_000;
/** When each watched actor first missed a health check (cleared once it answers). */
const openVrActorUnresponsiveSince = new Map<ActorId, number>();
/** Time after `STARTWEBXR` before a non-running overlay pump counts as a loss. */
const OPENVR_OVERLAY_GRACE_MS = 10_000;
/** How long a detach waits for dependants to stop touching the interfaces. */
const OPENVR_DETACH_SETTLE_MS = 5_000;

/**
 * Attachment state, mirrored into `__HEALTH__` so the agent REPL can see what
 * the supervisor is doing (and why it last detached) in a live session.
 */
const supervisor = {
  running: false,
  /** In-flight supervision pass, awaited by `PREPARESHUTDOWN`. */
  idle: null as Promise<void> | null,
  /** Set by `DETACHOPENVR`; the next pass performs the ordered detach. */
  requestDetach: false,
  phase: "off" as "off" | "detached" | "attached",
  attachment: null as OpenVrAttachment | null,
  openvr: null as OpenVrStatus | null,
  lastReason: null as string | null,
  lastTransitionAt: 0,
  attachCount: 0,
  detachCount: 0,
};

/** Actors that asked to hear about SteamVR attaching and detaching (`WATCHSTEAMVR`). */
const steamVrWatchers = new Set<ActorId>();

function tellSteamVrWatchers(attached: boolean): void {
  for (const watcher of steamVrWatchers) {
    try {
      PostMan.PostMessage({ target: watcher, type: "STEAMVR", payload: { attached } });
    } catch (error) {
      supLog.warning("STEAMVR to {watcher} failed: {error}", { watcher, error: messageOf(error) });
    }
  }
}

/** Set by [createSupervisedScene]; `--novr` never creates OpenVR actors. */
let supervisedActors: SupervisedSceneActors | null = null;

/**
 * Actor ids the client surface drives. `petplay/client.ts` (and the desktop
 * window's own REPL calls) resolve everything through these names, so the
 * desktop view can be started and stopped after boot like any other actor.
 */
const clientActors = {
  wristMenu: null as ActorId | null,
  webxr: null as ActorId | null,
  agentRepl: null as ActorId | null,
  desktopInput: null as ActorId | null,
  desktopSource: null as ActorId | null,
  /** Started on demand by `STARTDESKTOPCONTROL` — the interactive desktop view actor. */
  desktopControl: null as ActorId | null,
  /** Started on demand by `STARTDESKTOPVIEW` — the decoupled IR-consumer view actor. */
  desktopView: null as ActorId | null,
  /** Started on demand by `STARTVRCCAMERAVIEW` — the transparent VRChat camera layer. */
  vrcCameraView: null as ActorId | null,
  /** Started on demand by `STARTVRCDEPTH` — VRChat window capture and depth block decode. */
  vrchatDepth: null as ActorId | null,
  /** Always-on VRChat instance peer discovery + TOFU trust (`petplay/vrcPeers.ts`). */
  vrcPeers: null as ActorId | null,
  /** Starts and stops each mod's actor (`petplay/modManager.ts`). */
  modManager: null as ActorId | null,
  /** webxr's decoupled renderer process (`petplay/overlayRenderOwner.ts`), reported by webxr. */
  renderer: null as ActorId | null,
};

function clientActorRegistry() {
  const attachment = supervisor.attachment;
  return {
    main: state.id,
    ...(clientActors.wristMenu ? { wristMenu: clientActors.wristMenu } : {}),
    ...(clientActors.webxr ? { webxr: clientActors.webxr } : {}),
    ...(clientActors.agentRepl ? { agentRepl: clientActors.agentRepl } : {}),
    ...(clientActors.desktopInput ? { desktopInput: clientActors.desktopInput } : {}),
    ...(clientActors.desktopSource ? { desktopSource: clientActors.desktopSource } : {}),
    ...(clientActors.desktopControl ? { desktopControl: clientActors.desktopControl } : {}),
    ...(clientActors.desktopView ? { desktopView: clientActors.desktopView } : {}),
    ...(clientActors.vrcCameraView ? { vrcCameraView: clientActors.vrcCameraView } : {}),
    ...(clientActors.vrchatDepth ? { vrchatDepth: clientActors.vrchatDepth } : {}),
    ...(clientActors.vrcPeers ? { vrcPeers: clientActors.vrcPeers } : {}),
    ...(clientActors.modManager ? { modManager: clientActors.modManager } : {}),
    ...(clientActors.renderer ? { renderer: clientActors.renderer } : {}),
    ...(supervisedActors ? { openvr: supervisedActors.ivr } : {}),
    ...(attachment
      ? {
        hmd: attachment.hmd,
        origin: attachment.origin,
        displayOverlayHost: attachment.displayOverlayHost,
      }
      : {}),
  };
}

/** Publishes the name→id registry the agent REPL resolves actor names through. */
function registerClientActors(): void {
  const actorRegistry = clientActorRegistry();
  if (clientActors.agentRepl != null) {
    PostMan.PostMessage({
      target: clientActors.agentRepl,
      type: "REGISTER_ACTORS",
      payload: actorRegistry,
    });
  }
  log.debug("actor registry updated", { actorRegistry });
}

/**
 * Shuts a child actor down through Stageforge. A hook that fails or times out is
 * logged and leaves the worker alive, as before; callers still bound the wait with
 * `waitForActorsStopped`.
 */
async function stopActor(id: ActorId): Promise<void> {
  await PostMan.shutdown(id).catch((error) => {
    log.warning("actor shutdown failed for {actorId}: {error}", {
      actorId: id,
      error: messageOf(error),
    });
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Awaited actor message with a deadline and `{__actorError}` unwrapping. */
async function callActor<T>(
  target: ActorId,
  type: string,
  timeoutMs: number = OPENVR_CALL_TIMEOUT_MS,
): Promise<T> {
  const result = await withTimeout(
    PostMan.PostMessage({ target, type, payload: null }, true),
    timeoutMs,
    `${type} on ${target}`,
  );
  const actorError = (result as { __actorError?: { message?: string } } | null)
    ?.__actorError;
  if (actorError != null) {
    throw new Error(`${type} failed: ${actorError.message ?? "actor dispatch failed"}`);
  }
  return result as T;
}

async function actorIsResponsive(target: ActorId, timeoutMs: number): Promise<boolean> {
  try {
    await callActor(target, "HEALTH", timeoutMs);
    return true;
  } catch {
    return false;
  }
}

async function queryOpenVrStatus(ivr: ActorId): Promise<OpenVrStatus | null> {
  try {
    const health = await callActor<{ details?: OpenVrStatus }>(
      ivr,
      "HEALTH",
      OPENVR_HEALTH_TIMEOUT_MS,
    );
    return health?.details ?? null;
  } catch {
    return null;
  }
}

async function queryWebXrStatus(webxr: ActorId): Promise<WebXrOverlayStatus | null> {
  try {
    const health = await callActor<{ details?: WebXrOverlayStatus }>(
      webxr,
      "HEALTH",
      OPENVR_HEALTH_TIMEOUT_MS,
    );
    return health?.details ?? null;
  } catch {
    return null;
  }
}

function registerSceneActors(actors: SupervisedSceneActors): void {
  supervisedActors = actors;
  clientActors.wristMenu = actors.wristMenu;
  clientActors.webxr = actors.webxr;
  clientActors.agentRepl = actors.agentRepl;
  clientActors.desktopInput = actors.desktopInput;
  clientActors.desktopSource = actors.desktopSource;
  clientActors.vrcPeers = actors.vrcPeers;
  registerClientActors();
}

let remoteMediaActor: ActorId | null = null;
async function startRemoteMedia(payload: RemoteMediaRequest) {
  if (!remoteMediaActor) {
    const actor = await PostMan.create("./remoteMediaOverlay.ts", import.meta.url, {
      worker: "process",
    });
    remoteMediaActor = resolveActorId(actor);
  }
  return await withTimeout(
    PostMan.PostMessage({ target: remoteMediaActor, type: "STARTMEDIA", payload }, true),
    OPENVR_CALL_TIMEOUT_MS,
    "start remote media",
  );
}
async function stopRemoteMedia() {
  const id = remoteMediaActor;
  if (!id) return true;
  await callActor(id, "STOPMEDIA", 10000);
  await stopActor(id);
  await waitForActorsStopped([id]);
  remoteMediaActor = null;
  return true;
}

/** Starts (or restarts) the desktop view actor; its window opens on this machine. */
async function startDesktopView() {
  const existing = clientActors.desktopControl;
  if (existing != null && await actorIsResponsive(existing, OPENVR_HEALTH_TIMEOUT_MS)) {
    PostMan.PostMessage({
      target: existing,
      type: "STARTDESKTOPCONTROL",
      payload: desktopViewPayload(),
    });
    return await getDesktopViewStatus();
  }
  if (existing != null) {
    await stopActor(existing);
    await waitForActorsStopped([existing]);
    clientActors.desktopControl = null;
  }
  const actor = await PostMan.create("./desktopControlSurface.tsx", import.meta.url);
  clientActors.desktopControl = resolveActorId(actor);
  PostMan.PostMessage({
    target: actor,
    type: "STARTDESKTOPCONTROL",
    payload: desktopViewPayload(),
  });
  registerClientActors();
  log.info("desktop view actor started {actorId}", { actorId: clientActors.desktopControl });
  return await getDesktopViewStatus();
}

async function stopDesktopView() {
  const id = clientActors.desktopControl;
  if (id == null) {
    return await getDesktopViewStatus();
  }
  await callActor(id, "STOPDESKTOPCONTROL").catch((error) => {
    log.warning("STOPDESKTOPCONTROL failed: {error}", { error: messageOf(error) });
  });
  await stopActor(id);
  await waitForActorsStopped([id]);
  clientActors.desktopControl = null;
  registerClientActors();
  log.info("desktop view actor stopped");
  return await getDesktopViewStatus();
}

function desktopViewPayload() {
  return {
    wristMenuActor: clientActors.wristMenu,
    displayOverlayHostActor: supervisor.attachment?.displayOverlayHost ?? null,
    desktopInputActor: clientActors.desktopInput,
    webxrTarget: "webxr",
  };
}

/**
 * Decoupled desktop view: a window process that renders this scene's IR instead
 * of mounting a second scene. Independent render rate; one scene update.
 */
async function startDecoupledDesktopView(capture: DecoupledViewPayload | null = null) {
  const existing = clientActors.desktopView;
  if (existing != null && await actorIsResponsive(existing, OPENVR_HEALTH_TIMEOUT_MS)) {
    PostMan.PostMessage({
      target: existing,
      type: "STARTDESKTOPVIEW",
      payload: decoupledDesktopViewPayload(capture),
    });
    return await getDecoupledDesktopViewStatus();
  }
  if (existing != null) {
    await stopActor(existing);
    await waitForActorsStopped([existing]);
    clientActors.desktopView = null;
  }
  const actor = await PostMan.create("./desktopView.ts", import.meta.url, {
    worker: "process",
  });
  clientActors.desktopView = resolveActorId(actor);
  PostMan.PostMessage({
    target: actor,
    type: "STARTDESKTOPVIEW",
    payload: decoupledDesktopViewPayload(capture),
  });
  registerClientActors();
  log.info("decoupled desktop view actor started {actorId}", { actorId: clientActors.desktopView });
  return await getDecoupledDesktopViewStatus();
}

async function stopDecoupledDesktopView() {
  const id = clientActors.desktopView;
  if (id == null) {
    return await getDecoupledDesktopViewStatus();
  }
  await callActor(id, "STOPDESKTOPVIEW").catch((error) => {
    log.warning("STOPDESKTOPVIEW failed: {error}", { error: messageOf(error) });
  });
  await stopActor(id);
  await waitForActorsStopped([id]);
  clientActors.desktopView = null;
  registerClientActors();
  log.info("decoupled desktop view actor stopped");
  return await getDecoupledDesktopViewStatus();
}

/** Client-requested extras for a decoupled view start (see `desktopView.ts`). */
type DecoupledViewPayload = {
  capturePath?: string | null;
  hidden?: boolean;
  width?: number;
  height?: number;
};

function decoupledDesktopViewPayload(capture: DecoupledViewPayload | null = null) {
  return {
    webxrTarget: clientActors.webxr,
    width: capture?.width ?? getNumberArg("--desktop-view-width", 1280),
    height: capture?.height ?? getNumberArg("--desktop-view-height", 720),
    fps: getNumberArg("--desktop-view-fps", 120),
    diagnostics: Deno.args.includes("--desktop-view-diagnostics"),
    title: Deno.args.find((arg) => arg.startsWith("--desktop-view-title="))
      ?.split("=", 2)[1] ?? "PetPlay Desktop View",
    capturePath: capture?.capturePath ?? null,
    hidden: capture?.hidden ?? false,
  };
}

/** Client-requested extras for the VRC camera layer (see `desktopView.ts`). */
type VrcCameraViewPayload = {
  x?: number;
  y?: number;
  depthDebug?: boolean;
  width?: number;
  height?: number;
  fovYDeg?: number;
  diagnostics?: boolean;
};

/**
 * The VRChat camera layer is a second `desktopView` instance, so a preview and a
 * recording layer can run side by side. Its size should match VRChat's stream output
 * so OBS can stack the two captures 1:1.
 */
async function startVrcCameraView(options: VrcCameraViewPayload | null) {
  // The webxr actor owns edits; reload persisted settings for CLI starts too.
  loadSettings();
  const [width, height] = getSetting("vrcCameraResolution").split("x").map(Number);
  const payload = {
    webxrTarget: clientActors.webxr,
    camera: "vrc" as const,
    depthDebug: options?.depthDebug ?? false,
    depthTarget: clientActors.vrchatDepth,
    x: options?.x,
    y: options?.y,
    width: options?.width ?? getNumberArg("--vrc-camera-view-width", width),
    height: options?.height ?? getNumberArg("--vrc-camera-view-height", height),
    fovYDeg: options?.fovYDeg ?? getNumberArg("--vrc-camera-fov", 45),
    fps: getNumberArg("--vrc-camera-view-fps", 60),
    diagnostics: options?.diagnostics ?? false,
    title: "PetPlay VRC Camera",
  };
  const existing = clientActors.vrcCameraView;
  if (existing != null && await actorIsResponsive(existing, OPENVR_HEALTH_TIMEOUT_MS)) {
    PostMan.PostMessage({ target: existing, type: "STARTDESKTOPVIEW", payload });
    return await getVrcCameraViewStatus();
  }
  if (existing != null) {
    await stopActor(existing);
    await waitForActorsStopped([existing]);
    clientActors.vrcCameraView = null;
  }
  const actor = await PostMan.create("./desktopView.ts", import.meta.url, {
    worker: "process",
  });
  clientActors.vrcCameraView = resolveActorId(actor);
  PostMan.PostMessage({ target: actor, type: "STARTDESKTOPVIEW", payload });
  registerClientActors();
  log.info("vrc camera view started {actorId}", { actorId: clientActors.vrcCameraView });
  return await getVrcCameraViewStatus();
}

async function stopVrcCameraView() {
  const id = clientActors.vrcCameraView;
  if (id == null) {
    return await getVrcCameraViewStatus();
  }
  await callActor(id, "STOPDESKTOPVIEW").catch((error) => {
    log.warning("vrc camera STOPDESKTOPVIEW failed: {error}", { error: messageOf(error) });
  });
  await stopActor(id);
  await waitForActorsStopped([id]);
  clientActors.vrcCameraView = null;
  registerClientActors();
  log.info("vrc camera view stopped");
  return await getVrcCameraViewStatus();
}

async function startVrcDepth(options: { grid?: number } | null) {
  let id = clientActors.vrchatDepth;
  if (id != null && !(await actorIsResponsive(id, OPENVR_HEALTH_TIMEOUT_MS))) {
    await stopActor(id);
    await waitForActorsStopped([id]);
    id = clientActors.vrchatDepth = null;
  }
  if (id == null) {
    const actor = await PostMan.create("./vrchatDepth.ts", import.meta.url, { worker: "process" });
    id = clientActors.vrchatDepth = resolveActorId(actor);
    registerClientActors();
    log.info("vrchat-depth started {actorId}", { actorId: id });
  }
  if (clientActors.webxr) {
    PostMan.PostMessage({ target: id, type: "ASSIGNWEBXR", payload: clientActors.webxr });
  }
  return await PostMan.PostMessage({ target: id, type: "STARTVRCDEPTH", payload: options }, true);
}

async function stopVrcDepth() {
  const id = clientActors.vrchatDepth;
  if (id == null) return { running: false };
  await PostMan.PostMessage({ target: id, type: "STOPVRCDEPTH", payload: null }, true).catch(
    () => {},
  );
  await stopActor(id);
  await waitForActorsStopped([id]);
  clientActors.vrchatDepth = null;
  registerClientActors();
  return { running: false };
}

async function getVrcDepthStatus() {
  const id = clientActors.vrchatDepth;
  const sync = clientActors.webxr
    ? await PostMan.PostMessage({
      target: clientActors.webxr,
      type: "GETVRCDEPTHSYNC",
      payload: null,
    }, true)
      .catch(() => null)
    : null;
  if (id == null) return { running: false, intake: null, sync };
  const intake = await PostMan.PostMessage(
    { target: id, type: "GETVRCDEPTHSTATUS", payload: null },
    true,
  )
    .catch((error) => ({ error: messageOf(error) }));
  return { running: true, intake, sync };
}

async function getVrcCameraViewStatus() {
  const id = clientActors.vrcCameraView;
  if (id == null) {
    publishVrcCameraLayer(false);
    return { running: false, actorId: null, details: null };
  }
  try {
    const health = await callActor<{ details?: { width?: number; height?: number } }>(
      id,
      "HEALTH",
      OPENVR_HEALTH_TIMEOUT_MS,
    );
    publishVrcCameraLayer(true, health?.details);
    return { running: true, actorId: id, details: health?.details ?? null };
  } catch {
    publishVrcCameraLayer(false);
    return { running: false, actorId: id, details: null };
  }
}

function publishVrcCameraLayer(running: boolean, size?: { width?: number; height?: number }): void {
  if (clientActors.webxr) {
    PostMan.PostMessage({
      target: clientActors.webxr,
      type: "VRCCAMERAVIEWSTATUS",
      payload: { running, width: size?.width ?? null, height: size?.height ?? null },
    });
  }
}

async function getDecoupledDesktopViewStatus() {
  const id = clientActors.desktopView;
  if (id == null) {
    return { running: false, actorId: null, details: null };
  }
  try {
    const health = await callActor<{ details?: unknown }>(id, "HEALTH", OPENVR_HEALTH_TIMEOUT_MS);
    return { running: true, actorId: id, details: health?.details ?? null };
  } catch {
    return { running: false, actorId: id, details: null };
  }
}

/** Numeric CLI argument with a positive-integer guard. */
function getNumberArg(name: string, fallback: number): number {
  const raw = Deno.args.find((arg) => arg.startsWith(`${name}=`))?.split("=", 2)[1];
  const parsed = raw == null ? NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : fallback;
}

async function getDesktopViewStatus() {
  const id = clientActors.desktopControl;
  if (id == null) {
    return { running: false, actorId: null, details: null };
  }
  try {
    const health = await callActor<{ details?: unknown }>(id, "HEALTH", OPENVR_HEALTH_TIMEOUT_MS);
    return { running: true, actorId: id, details: health?.details ?? null };
  } catch {
    return { running: false, actorId: id, details: null };
  }
}

function desktopOverlayConfig() {
  return {
    overlayKey: "petplay.displayOverlayHost.desktop",
    displayName: "PetPlay display",
    runScreenCapture: true,
    captureFrameLimit: 0,
    captureFps: getScreenCaptureFps(),
    initialWidthMeters: (16 / 9) * 0.5,
    enableMouseInput: true,
  };
}

/**
 * `STARTWEBXR` with or without an OpenVR runtime. The null-pointer payload is
 * the one `--novr` uses: emulated XR session, scene graph and desktop view keep
 * running, but nothing is presented to a headset.
 */
function startWebXr(
  actors: SupervisedSceneActors,
  pointers: OpenVrPointers | null,
  hmdDisplayFrequencyHz: number | null,
  displayOverlayHostActor: ActorId | null,
): void {
  const withRuntime = pointers != null;
  PostMan.PostMessage({
    target: actors.webxr,
    type: "STARTWEBXR",
    payload: {
      width: WEBXR_RENDER_WIDTH,
      height: WEBXR_RENDER_HEIGHT,
      title: "PetPlay WebXR",
      mainActor: state.id,
      debugWindow: false,
      sessionMode: "immersive-ar",
      alpha: true,
      overlayPointer: pointers?.overlay ?? null,
      vrSystemPointer: pointers?.system ?? null,
      controllerActor: null,
      wristMenuActor: actors.wristMenu,
      displayOverlayHostActor,
      desktopInputActor: actors.desktopInput,
      vrcPeersActor: actors.vrcPeers,
      overlayKey: "petplay.webxr.overlay",
      overlayName: "PetPlay WebXR Overlay",
      overlayWidthInMeters: 3,
      overlayDistance: 1,
      overlayRenderMode: WEBXR_OVERLAY_MODE,
      nativeRaylibDebug: withRuntime && getNativeRaylibOpenVrDebugEnabled(),
      nativeRaylibDebugWithHost: withRuntime && getNativeRaylibOpenVrDebugWithHostEnabled(),
      // Without a runtime there is no host IVRInput to sample.
      disableHostOpenVrInput: !withRuntime || getDisableHostOpenVrInputEnabled(),
      raylibBypassRaythree: withRuntime && getRaylibBypassRaythreeEnabled(),
      raylibOpenVrPacedRaythree: withRuntime && getRaylibOpenVrPacedRaythreeEnabled(),
      desktopViewControlEnabled: actors.desktopControlEnabled,
      hmdDisplayFrequencyHz,
      vrCompositorPointer: pointers?.compositor ?? null,
      /** Sample IVRInput on the webxr XR rAF (after compositor pacing) instead of a ~1kHz SAB writer. */
      vrInputPointer: pointers?.input ?? null,
      vrRenderModelsPointer: pointers?.renderModels ?? null,
      vrResourcesPointer: pointers?.resources ?? null,
      vrChaperoneSetupPointer: pointers?.chaperoneSetup ?? null,
    },
  });
}

async function readOpenVrPointers(ivr: ActorId): Promise<OpenVrPointers> {
  const [system, overlay, input, renderModels, resources, compositor, chaperoneSetup] =
    await Promise.all([
      callActor<number | bigint>(ivr, "GETOPENVRPTR"),
      callActor<number | bigint>(ivr, "GETOVERLAYPTR"),
      callActor<number | bigint>(ivr, "GETINPUTPTR"),
      callActor<number | bigint>(ivr, "GETRENDERMODELSPTR"),
      callActor<number | bigint | null>(ivr, "GETRESOURCESPTR").catch(() => null),
      callActor<number | bigint | null>(ivr, "GETCOMPOSITORPTR"),
      callActor<number | bigint | null>(ivr, "GETCHAPERONESETUPPTR"),
    ]);
  if (system == null || overlay == null || input == null || renderModels == null) {
    throw new Error("OpenVR interfaces are not all available");
  }
  return { system, overlay, input, renderModels, resources, compositor, chaperoneSetup };
}

/**
 * OpenVR-capable boot under supervision.
 *
 * The control plane — wrist menu, VRC camera origin, WebXR scene, desktop view
 * and the agent REPL — comes up immediately and keeps running whether or not
 * SteamVR is there. The SteamVR-facing actors (HMD, VRC origin, display overlay
 * host) are created on attach and shut down on detach, in dependency order: the
 * client runtime must outlive every wrapper built from its interface pointers.
 */
async function createSupervisedScene() {
  log.info("creating OpenVR actor");
  const ivr = await PostMan.create<typeof openVrApi>("./OpenVR.ts", import.meta.url);
  log.info("creating control-plane actors");
  const wristMenu = await PostMan.create("./wristMenu.ts", import.meta.url);
  const webxr = await PostMan.create("./webxr.ts", import.meta.url);
  const agentRepl = await PostMan.create("./agentRepl.ts", import.meta.url);
  const desktopInput = await PostMan.create("../rdp/desktopInput.ts", import.meta.url);
  const desktopSource = await PostMan.create("../rdp/desktopSource.ts", import.meta.url);
  PostMan.PostMessage({ target: webxr, type: "ASSIGN_INSTANCE_SOURCE", payload: resolveActorId(desktopSource) });
  const vrcPeers = await PostMan.create("./vrcPeers.ts", import.meta.url);
  const desktopControlEnabled = getDesktopControlEnabled();
  const actors: SupervisedSceneActors = {
    ivr: resolveActorId(ivr),
    wristMenu: resolveActorId(wristMenu),
    webxr: resolveActorId(webxr),
    agentRepl: resolveActorId(agentRepl),
    desktopInput: resolveActorId(desktopInput),
    desktopSource: resolveActorId(desktopSource),
    vrcPeers: resolveActorId(vrcPeers),
    desktopControlEnabled,
  };
  log.info("control-plane actors created");

  PostMan.PostMessage({
    target: ivr,
    type: "ASSIGNWEBXR",
    payload: resolveActorId(webxr),
  });
  PostMan.PostMessage({
    target: vrcPeers,
    type: "ASSIGNWEBXR",
    payload: webxr,
  });
  // Start the scene without OpenVR: the desktop view works with SteamVR closed,
  // and the supervisor re-starts the session with the runtime once it appears.
  startWebXr(actors, null, null, null);
  registerSceneActors(actors);
  if (desktopControlEnabled) {
    await startDesktopView();
  }
  // Other household machines' and trusted VRChat peers' desktops, as display outputs.
  const householdDesktops = await PostMan.create("./householdDesktops.ts", import.meta.url);
  // Local capturable windows as on-demand VR display outputs (single-process overlay host).
  const localWindows = await PostMan.create("./localWindows.ts", import.meta.url);
  PostMan.PostMessage({
    target: localWindows,
    type: "SETUP",
    payload: { source: actors.desktopSource, input: actors.desktopInput },
  });
  // This machine's displays for others (household `.secret` if present, and trusted VRChat peers):
  // the ones a display's Share action picks, or all with `--share-all-displays`.
  const share = await PostMan.create("./displayShare.ts", import.meta.url);
  await PostMan.PostMessage({
    target: share,
    type: "SETUP",
    payload: { source: actors.desktopSource, input: actors.desktopInput },
  }, true).catch((error) => log.error("displayShare setup failed: {error}", { error }));
  if (isEnabledArg("--share-all-displays")) {
    PostMan.PostMessage({ target: share, type: "SHAREALL", payload: null });
  }
  PostMan.PostMessage({
    target: vrcPeers,
    type: "ASSIGNSHARING",
    payload: {
      displayShare: resolveActorId(share),
      householdDesktops: resolveActorId(householdDesktops),
    },
  });

  supervisedActors = actors;
  void startMods(actors.webxr);
  supervisor.running = true;
  supervisor.idle = superviseOpenVrRuntime(actors).catch((error) => {
    supLog.error("supervisor stopped: {error}", { error: messageOf(error) });
  });
}

/** Bootstrap order matters for teardown as well: SteamVR-facing actors are re-created on attach. */
async function attachOpenVrRuntime(actors: SupervisedSceneActors): Promise<void> {
  const pointers = await readOpenVrPointers(actors.ivr);
  supLog.info("SteamVR available; attaching OpenVR actors");
  const created: ActorId[] = [];
  try {
    // The control-plane session is running without OpenVR; restart it with the
    // runtime so the overlay, pacer and IVRInput sampling come up.
    await callActor(actors.webxr, "STOPWEBXR", OPENVR_CALL_TIMEOUT_MS * 2).catch((error) => {
      supLog.warning("STOPWEBXR before attach failed: {error}", { error: messageOf(error) });
    });
    const hmd = await PostMan.create("./hmd.ts", import.meta.url);
    created.push(resolveActorId(hmd));
    PostMan.PostMessage({
      target: hmd,
      type: "INITOPENVR",
      payload: pointers.system,
    });
    const hmdDisplayFrequencyHz = await callActor<number | null>(
      resolveActorId(hmd),
      "GETHMDDISPLAYFREQUENCY",
    ).catch(() => null);
    const origin = await PostMan.create("./VRCOrigin.ts", import.meta.url);
    created.push(resolveActorId(origin));
    PostMan.PostMessage({
      target: origin,
      type: "INITOVROVERLAY",
      payload: pointers.overlay,
    });
    const displayOverlayHost = await PostMan.create(
      "./displayOverlayHost.ts",
      import.meta.url,
      { worker: "process" },
    );
    created.push(resolveActorId(displayOverlayHost));

    const attachment: OpenVrAttachment = {
      hmd: resolveActorId(hmd),
      origin: resolveActorId(origin),
      displayOverlayHost: resolveActorId(displayOverlayHost),
      attachedAt: Date.now(),
      uploadedFramesAtAttach: (await queryWebXrStatus(actors.webxr))?.uploadedFrames ?? 0,
    };
    supervisor.attachment = attachment;
    supervisor.phase = "attached";
    supervisor.attachCount += 1;
    supervisor.lastReason = null;
    supervisor.lastTransitionAt = Date.now();
    state.origin = origin;
    state.ivroverlay = pointers.overlay as bigint;

    PostMan.PostMessage({
      target: displayOverlayHost,
      type: "CONFIGUREDESKTOP",
      payload: desktopOverlayConfig(),
    });
    PostMan.PostMessage({
      target: displayOverlayHost,
      type: "SETDESKTOPSOURCE",
      payload: actors.desktopSource,
    });
    if (Deno.args.includes("--dev-start-desktop-overlay")) {
      PostMan.PostMessage({
        target: displayOverlayHost,
        type: "STARTDESKTOP",
        payload: desktopOverlayConfig(),
      });
    }
    PostMan.PostMessage({
      target: actors.wristMenu,
      type: "SETDISPLAYOVERLAYHOSTACTOR",
      payload: attachment.displayOverlayHost,
    });
    startWebXr(actors, pointers, hmdDisplayFrequencyHz, attachment.displayOverlayHost);
    PostMan.PostMessage({ target: origin, type: "ASSIGNHMD", payload: hmd });
    // The VRChat mod's OSC link, if the mod is on; it also assigns itself when it starts later.
    const vrchatLink = await PostMan.find("vrchatLink");
    if (vrchatLink) PostMan.PostMessage({ target: origin, type: "ASSIGNVRC", payload: vrchatLink });
    // Always wire VRCOrigin into webxr so shared VRChat world coordinates work
    // automatically whenever PetPlay/Origin/* (or legacy CustomObjectSync/*) OSC
    // arrives; the floating world-origin debug marker stays opt-in.
    const showOriginMarker = Deno.args.includes("--vrc-origin") ||
      Deno.args.includes("--vrc-origin-marker");
    PostMan.PostMessage({ target: origin, type: "ADDOVERLAY", payload: actors.webxr });
    PostMan.PostMessage({
      target: origin,
      type: "STARTORIGIN",
      payload: {
        name: "originoverlay",
        texture: "./resources/PetPlay.png",
        showMarker: showOriginMarker,
      },
    });
    registerSceneActors(actors);
    tellSteamVrWatchers(true);
    supLog.info("OpenVR attached (attach #{attachCount})", { attachCount: supervisor.attachCount });
  } catch (error) {
    for (const id of created.reverse()) {
      await stopActor(id);
    }
    supervisor.attachment = null;
    supervisor.phase = "detached";
    throw error;
  }
}

/** Waits until the shut-down actors stop answering, so no wrapper outlives the runtime. */
async function waitForActorsStopped(ids: readonly ActorId[]): Promise<void> {
  const deadline = performance.now() + OPENVR_DETACH_SETTLE_MS;
  while (performance.now() < deadline) {
    const alive = await Promise.all(ids.map((id) => actorIsResponsive(id, 400)));
    if (!alive.some(Boolean)) return;
    await wait(150);
  }
  supLog.warning("dependants still answering after detach; releasing the runtime anyway");
}

/**
 * SteamVR went away: stop using the interfaces in dependency order and release
 * the client runtime, then hand the scene back to the no-runtime payload so the
 * desktop view (and the spatial layout) survives.
 */
async function detachOpenVrRuntime(
  actors: SupervisedSceneActors,
  attachment: OpenVrAttachment,
  reason: string,
): Promise<void> {
  supervisor.phase = "detached";
  supervisor.lastReason = reason;
  supervisor.attachment = null;
  supLog.info("detaching OpenVR: {reason}", { reason });
  tellSteamVrWatchers(false);

  // 1. `webxr` drops its overlay, pacer and IVRInput wrappers first.
  await callActor(actors.webxr, "STOPWEBXR", OPENVR_CALL_TIMEOUT_MS * 2).catch((error) => {
    supLog.warning("STOPWEBXR during detach failed: {error}", { error: messageOf(error) });
  });
  // 2. Nobody points at the dying overlay host any more; the desktop view keeps
  //    rendering through a session without a runtime.
  PostMan.PostMessage({
    target: actors.wristMenu,
    type: "SETDISPLAYOVERLAYHOSTACTOR",
    payload: null,
  });
  startWebXr(actors, null, null, null);
  // 3. Dependants: their shutdown hooks destroy overlays while the runtime is
  //    still alive, which is the only safe order.
  for (const id of [attachment.displayOverlayHost, attachment.origin, attachment.hmd]) {
    await stopActor(id);
  }
  await waitForActorsStopped([attachment.displayOverlayHost, attachment.origin, attachment.hmd]);
  // 4. Now the client runtime itself can go; `TRYINIT` will build a new one.
  await callActor(actors.ivr, "RELEASE").catch((error) => {
    supLog.warning("RELEASE failed: {error}", { error: messageOf(error) });
  });
  state.ivroverlay = null;
  state.origin = null;
  supervisor.detachCount += 1;
  supervisor.lastTransitionAt = Date.now();
  registerSceneActors(actors);
  supLog.info("OpenVR detached (detach #{detachCount})", { detachCount: supervisor.detachCount });
}

/** True once the runtime is unusable and the attachment has to come down. */
async function openVrLossReason(
  actors: SupervisedSceneActors,
  attachment: OpenVrAttachment,
): Promise<string | null> {
  const openvr = await queryOpenVrStatus(actors.ivr);
  supervisor.openvr = openvr;
  if (openvr == null) return "openvr actor unreachable";
  if (openvr.runtimeQuit) return "SteamVR asked the client to quit";
  if (!openvr.ready) return `runtime released (${openvr.initError ?? "not initialized"})`;
  const watched: Array<[string, ActorId]> = [
    ["hmd", attachment.hmd],
    ["origin", attachment.origin],
    ["display overlay host", attachment.displayOverlayHost],
  ];
  for (const [label, id] of watched) {
    if (await actorIsResponsive(id, OPENVR_HEALTH_TIMEOUT_MS)) {
      openVrActorUnresponsiveSince.delete(id);
      continue;
    }
    const since = openVrActorUnresponsiveSince.get(id) ?? Date.now();
    openVrActorUnresponsiveSince.set(id, since);
    if (Date.now() - since >= OPENVR_ACTOR_STOPPED_GRACE_MS) {
      openVrActorUnresponsiveSince.delete(id);
      return `${label} actor stopped`;
    }
    supLog.warning("{label} actor not answering; waiting before detaching", { label });
  }
  // A hard SteamVR kill delivers no event; the stalled overlay pump is the
  // first thing that notices. A webxr worker that is stopping (hot reload, watchdog restart) also
  // has a ready overlay with no pump for a moment; that used to exit the whole server.
  if (Date.now() - attachment.attachedAt > OPENVR_OVERLAY_GRACE_MS) {
    const status = await queryWebXrStatus(actors.webxr);
    const raylib = status?.raylib;
    const uploaded = status?.uploadedFrames ?? 0;
    if (
      raylib?.expected === true && raylib.overlayReady === true &&
      raylib.running !== true && raylib.stopping !== true &&
      uploaded > attachment.uploadedFramesAtAttach
    ) {
      return "overlay pump stopped";
    }
  }
  return null;
}

async function superviseOpenVrRuntime(actors: SupervisedSceneActors): Promise<void> {
  supervisor.phase = "detached";
  supervisor.lastTransitionAt = Date.now();
  supLog.info("watching for SteamVR; the desktop view stays available while it is away");
  while (supervisor.running) {
    try {
      if (supervisor.attachment == null) {
        const status = await queryOpenVrStatus(actors.ivr);
        supervisor.openvr = status;
        if (status?.ready) {
          await attachOpenVrRuntime(actors);
        } else if (status != null) {
          supervisor.openvr = await callActor<OpenVrStatus>(actors.ivr, "TRYINIT");
        }
        await wait(OPENVR_DETACHED_POLL_MS);
        continue;
      }
      const requested = supervisor.requestDetach;
      supervisor.requestDetach = false;
      const reason = requested
        ? "operator request"
        : await openVrLossReason(actors, supervisor.attachment);
      if (reason != null) {
        await detachOpenVrRuntime(actors, supervisor.attachment, reason);
        if (!requested && !Deno.args.includes(OPENVR_REATTACH_ARG)) {
          supLog.info("exiting with SteamVR ({reason})", { reason });
          supervisor.running = false;
          requestProcessExit(`SteamVR session ended (${reason})`);
          return;
        }
      }
      await wait(OPENVR_ATTACHED_POLL_MS);
    } catch (error) {
      supervisor.lastReason = messageOf(error);
      supLog.error("supervisor pass failed: {error}", { error: supervisor.lastReason });
      await wait(OPENVR_DETACHED_POLL_MS);
    }
  }
}

function getSupervisorHealth() {
  return {
    running: supervisor.running,
    phase: supervisor.phase,
    attachCount: supervisor.attachCount,
    detachCount: supervisor.detachCount,
    lastReason: supervisor.lastReason,
    lastTransitionAt: supervisor.lastTransitionAt,
    openvr: supervisor.openvr,
    desktopViewActor: clientActors.desktopView,
    attachment: supervisor.attachment == null ? null : {
      hmd: supervisor.attachment.hmd,
      origin: supervisor.attachment.origin,
      displayOverlayHost: supervisor.attachment.displayOverlayHost,
      attachedAt: supervisor.attachment.attachedAt,
    },
  };
}

async function createNoOpenVrScene() {
  log.info("OpenVR actors disabled (--novr)");

  const wristMenu = await PostMan.create("./wristMenu.ts", import.meta.url);
  const webxr = await PostMan.create("./webxr.ts", import.meta.url);
  // A --novr server injects nothing into the real desktop (playtests click displays and press
  // keys) unless asked: PETPLAY_NOVR_DESKTOP_INPUT=1, for tests with a stand-in helper.
  const desktopInput = Deno.env.get("PETPLAY_NOVR_DESKTOP_INPUT") === "1"
    ? resolveActorId(await PostMan.create("../rdp/desktopInput.ts", import.meta.url))
    : null;
  const desktopControlEnabled = getDesktopControlEnabled();
  const agentRepl = desktopControlEnabled || getAgentReplEnabled()
    ? await PostMan.create("./agentRepl.ts", import.meta.url)
    : null;
  const vrcPeers = await PostMan.create("./vrcPeers.ts", import.meta.url);

  clientActors.wristMenu = resolveActorId(wristMenu);
  clientActors.webxr = resolveActorId(webxr);
  clientActors.agentRepl = agentRepl ? resolveActorId(agentRepl) : null;
  clientActors.desktopInput = desktopInput;
  clientActors.vrcPeers = resolveActorId(vrcPeers);
  registerClientActors();

  PostMan.PostMessage({
    target: vrcPeers,
    type: "ASSIGNWEBXR",
    payload: webxr,
  });

  PostMan.PostMessage({
    target: webxr,
    type: "STARTWEBXR",
    payload: {
      width: WEBXR_RENDER_WIDTH,
      height: WEBXR_RENDER_HEIGHT,
      title: "PetPlay WebXR",
      mainActor: state.id,
      debugWindow: false,
      sessionMode: "immersive-ar",
      alpha: true,
      overlayPointer: null,
      vrSystemPointer: null,
      controllerActor: null,
      wristMenuActor: wristMenu,
      displayOverlayHostActor: null,
      desktopInputActor: desktopInput,
      vrcPeersActor: resolveActorId(vrcPeers),
      overlayRenderMode: "raylib" as OverlayRenderMode,
      nativeRaylibDebug: false,
      nativeRaylibDebugWithHost: false,
      disableHostOpenVrInput: true,
      raylibBypassRaythree: false,
      raylibOpenVrPacedRaythree: false,
      desktopViewControlEnabled: desktopControlEnabled,
      hmdDisplayFrequencyHz: null,
      vrCompositorPointer: null,
      vrInputPointer: null,
      vrRenderModelsPointer: null,
      vrChaperoneSetupPointer: null,
    },
  });

  if (desktopControlEnabled) {
    await startDesktopView();
    log.info(
      "Desktop mode active; screen capture/display overlay is disabled until a non-OpenVR presentation backend is available",
    );
  }
  void startMods(resolveActorId(webxr));
}

/** Mods (`markdown/petplay-modloader/README.md`): the manager starts each enabled mod's actor. */
async function startMods(webxr: ActorId) {
  try {
    const manager = resolveActorId(await PostMan.create("./modManager.ts", import.meta.url));
    clientActors.modManager = manager;
    registerClientActors();
    await PostMan.PostMessage({
      target: manager,
      type: "STARTMODS",
      payload: { mainActor: state.id, shell: webxr },
    }, true);
  } catch (error) {
    log.error("mods failed to start: {error}", { error: messageOf(error) });
  }
}

async function spawnOverlay(name: string): Promise<ActorId> {
  if (getNoOpenVrEnabled()) {
    throw new Error("Cannot spawn OpenVR overlay while --novr is enabled");
  }
  log.info("Attempting to spawn overlay {name}", { name });
  const overlay = await PostMan.create("./genericoverlay.ts", import.meta.url);
  PostMan.PostMessage({
    target: overlay,
    type: "INITOVROVERLAY",
    payload: state.ivroverlay,
  });

  PostMan.PostMessage({
    target: overlay,
    type: "STARTOVERLAY",
    payload: {
      name: name,
      texture: "./resources/P1.png",
      sync: false,
    },
  });

  PostMan.PostMessage({
    target: state.origin!,
    type: "ADDOVERLAY",
    payload: overlay,
  });

  PostMan.PostMessage({
    target: overlay,
    type: "SETOVERLAYLOCATION",
    payload: state.inputstate![0].pose.mDeviceToAbsoluteTracking,
  });

  //state.overlays.push(overlay);
  return overlay;
}

async function inputloop(inputactor: string) {
  while (true) {
    const inputstate = await PostMan.PostMessage({
      target: inputactor,
      type: "GETCONTROLLERDATA",
      payload: null,
    }, true) as actionData;
    state.inputstate = inputstate;

    if (state.overlays.length > 0) {
      if (inputstate[2].bState) {
        PostMan.PostMessage({
          target: state.overlays,
          type: "SETOVERLAYLOCATION",
          payload: inputstate[0].pose.mDeviceToAbsoluteTracking,
        });
      } else if (inputstate[3].bState) {
        PostMan.PostMessage({
          target: state.overlays,
          type: "SETOVERLAYLOCATION",
          payload: inputstate[1].pose.mDeviceToAbsoluteTracking,
        });
      }

      await wait(10);
    }

    //#region JANK
    const transformer: OpenVR.HmdMatrix34 = {
      m: [
        [1.0000000, 0.0000000, 0.0000000, 0.01],
        [0.0000000, 0.7071068, 0.7071068, -0.05],
        [0.0000000, -0.7071068, 0.7071068, 0.01],
      ],
    };

    const controller1: OpenVR.HmdMatrix34 = {
      m: [
        [...inputstate[0].pose.mDeviceToAbsoluteTracking.m[0]],
        [...inputstate[0].pose.mDeviceToAbsoluteTracking.m[1]],
        [...inputstate[0].pose.mDeviceToAbsoluteTracking.m[2]],
      ],
    };
    const controller2: OpenVR.HmdMatrix34 = {
      m: [
        [...inputstate[1].pose.mDeviceToAbsoluteTracking.m[0]],
        [...inputstate[1].pose.mDeviceToAbsoluteTracking.m[1]],
        [...inputstate[1].pose.mDeviceToAbsoluteTracking.m[2]],
      ],
    };

    const controller1mod = multiplyMatrix(controller1, transformer);
    const controller2mod = multiplyMatrix(controller2, transformer);

    inputstate[0].pose.mDeviceToAbsoluteTracking = controller1mod;
    inputstate[1].pose.mDeviceToAbsoluteTracking = controller2mod;
    //#endregion

    await wait(10);
  }
}

type actionData = [
  OpenVR.InputPoseActionData,
  OpenVR.InputPoseActionData,
  OpenVR.InputDigitalActionData,
  OpenVR.InputDigitalActionData,
];
