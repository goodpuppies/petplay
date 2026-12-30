import { isPhoneView } from "../classes/phoneView.ts";
import { selectXrRuntime, usesOpenXr } from "../classes/xrRuntime.ts";
import { detectXrRuntime } from "../classes/xrRuntimeChoice.ts";
import type { RemoteMediaRequest } from "./remoteMediaOverlay.ts";
import type { StartDesktopViewPayload } from "./desktopView.ts";
import { actorState, PostMan, System } from "../submodules/stageforge/mod.ts";
import { wait } from "../classes/utils.ts";
import { clampCaptureFps } from "../classes/ScreenCapturer/scclass.ts";
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import { getPetplayLogger, initLogging, logNotice } from "../classes/logging.ts";

initLogging({ actor: "main" });
const log = getPetplayLogger("main");
const supLog = getPetplayLogger(["main", "supervisor"]);
import { type ActorId, resolveActorId } from "../submodules/stageforge/src/lib/types.ts";
import { MainStdinHandler } from "../classes/mainStdinHandler.ts";
import { OverlayRenderMode } from "./webxr.ts";
import type { api as openVrApi } from "./OpenVR.ts";
import { requestProcessExit, requestProcessRestart } from "../classes/processExitRequest.ts";
import { canRestart } from "../classes/restart.ts";
import {
  claimSharingRestart,
  SHARING_LINK_CHECK_MS,
  type SharingLink,
  type SharingLinkEvent,
  SharingLinkWatch,
} from "../classes/sharingLink.ts";
import { getSetting, loadSettings } from "../classes/settings.ts";
import { OPENVR_REATTACH_ARG } from "../classes/steamVrProcess.ts";

const state = actorState({
  name: "main",
  ivroverlay: null as null | bigint,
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
      clearInterval(sharingLinkTimer);
    },
    /** Host teardown announces itself before it starts shutting actors down. */
    PREPARESHUTDOWN: async (_payload: unknown) => {
      clearInterval(sharingLinkTimer);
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
      if (supervisedActors?.ivr == null) {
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
      return { ...steamVrNotice(), desktopControl: getDesktopControlEnabled() };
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
    selectXrRuntime("steamvr");
    await createNoOpenVrScene();
  } else {
    const { runtime, reason } = detectXrRuntime();
    log.info("VR runtime: {runtime} ({reason})", {
      runtime: runtime === "openxr" ? "OpenXR" : "SteamVR",
      reason,
    });
    selectXrRuntime(runtime);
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
  displayOverlayHost: ActorId;
  attachedAt: number;
  /** `webxr` uploaded frames at attach: distinguishes a stalled pump from a fresh one. */
  uploadedFramesAtAttach: number;
};

type SupervisedSceneActors = {
  /** The OpenVR client; null with OpenXR. */
  ivr: ActorId | null;
  wristMenu: ActorId;
  webxr: ActorId;
  agentRepl: ActorId;
  /** This machine's desktop input injector (`rdp/desktopInput.ts`); needs no OpenVR. */
  desktopInput: ActorId;
  /** This machine's desktop capture (`rdp/desktopSource.ts`); the overlay host's frames. */
  desktopSource: ActorId;
  /** VRChat instance peer discovery + TOFU identity (`petplay/peers.ts`). */
  peers: ActorId;
  desktopControlEnabled: boolean;
};

type OpenVrSceneActors = SupervisedSceneActors & { ivr: ActorId };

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
/** The same for the actor that holds the OpenVR client, whose loss ends PetPlay. */
const OPENVR_UNREACHABLE_GRACE_MS = 30_000;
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
/** While attached: what a watcher needs to put things in SteamVR (the `hmd` actor, IVROverlay). */
/** With OpenXR (`attachOpenXr`) `overlay` is null: there are no SteamVR overlays. */
let steamVrAttachedInfo: { hmd: ActorId; overlay: number | bigint | null } | null = null;
/** How long a detach waits for each watcher to answer that it stopped using SteamVR. */
const STEAMVR_WATCHER_DETACH_MS = 3_000;

type SteamVrNotice =
  | { attached: true; hmd: ActorId; overlay: number | bigint | null }
  | { attached: false };

function steamVrNotice(): SteamVrNotice {
  return steamVrAttachedInfo ? { attached: true, ...steamVrAttachedInfo } : { attached: false };
}

/**
 * `STEAMVR` to every watcher. On detach each must answer (after it stopped using the interfaces)
 * before the runtime is released, within {@link STEAMVR_WATCHER_DETACH_MS}.
 */
async function tellSteamVrWatchers(): Promise<void> {
  const notice = steamVrNotice();
  await Promise.all([...steamVrWatchers].map(async (watcher) => {
    try {
      if (notice.attached) {
        PostMan.PostMessage({ target: watcher, type: "STEAMVR", payload: notice });
        return;
      }
      await Promise.race([
        PostMan.PostMessage({ target: watcher, type: "STEAMVR", payload: notice }, true),
        wait(STEAMVR_WATCHER_DETACH_MS).then(() => {
          throw new Error(`no answer in ${STEAMVR_WATCHER_DETACH_MS} ms`);
        }),
      ]);
    } catch (error) {
      supLog.warning("STEAMVR to {watcher} failed: {error}", { watcher, error: messageOf(error) });
    }
  }));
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
  /** Always-on VRChat instance peer discovery + TOFU trust (`petplay/peers.ts`). */
  peers: null as ActorId | null,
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
    ...(clientActors.peers ? { peers: clientActors.peers } : {}),
    ...(clientActors.modManager ? { modManager: clientActors.modManager } : {}),
    ...(clientActors.renderer ? { renderer: clientActors.renderer } : {}),
    ...(supervisedActors?.ivr ? { openvr: supervisedActors.ivr } : {}),
    ...(attachment
      ? {
        hmd: attachment.hmd,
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
  clientActors.peers = actors.peers;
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
  record?: StartDesktopViewPayload["record"];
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
    record: capture?.record,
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
  openXrHmdActor: ActorId | null = null,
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
      wristMenuActor: actors.wristMenu,
      displayOverlayHostActor,
      desktopInputActor: actors.desktopInput,
      peersActor: actors.peers,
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
      openXr: usesOpenXr(),
      hmdActor: openXrHmdActor,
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

const SHARING_LINK_NOTICES: Record<SharingLinkEvent, string> = {
  reconnected: "Sharing had stopped working and was reconnected",
  restarting: "Sharing stopped working: PetPlay restarts in a few seconds",
  broken: "Sharing stopped working: restart PetPlay to share again",
};
/** Time to read why, before the restart. */
const SHARING_RESTART_DELAY_MS = 5_000;

let sharingLinkTimer: ReturnType<typeof setInterval> | undefined;

/** Keeps the scene linked to the instance manager and the desktop source (`sharingLink.ts`). */
function watchSharingLink(
  actors: { webxr: ActorId; peers: ActorId; desktopSource: ActorId | null },
): void {
  const watch = new SharingLinkWatch({
    actual: () => callActor<SharingLink>(actors.webxr, "SHARED_SCENE_STATUS"),
    expected: async () => ({
      manager: (await callActor<{ instanceManager: string | null }>(actors.peers, "STATUS"))
        .instanceManager,
      source: actors.desktopSource,
    }),
    repair: async (missing, expected) => {
      const types = { manager: "ASSIGN_INSTANCE_MANAGER", source: "ASSIGN_INSTANCE_SOURCE" };
      for (const key of missing) {
        await PostMan.PostMessage({
          target: actors.webxr,
          type: types[key],
          payload: expected[key],
        }, true);
      }
    },
    restart: () => {
      if (!canRestart() || !claimSharingRestart()) return false;
      setTimeout(
        () => requestProcessRestart("the scene lost its link for sharing"),
        SHARING_RESTART_DELAY_MS,
      );
      return true;
    },
    report: (event, missing) => {
      supLog.warning("sharing link lost ({missing}): {event}", {
        missing: missing.join(", "),
        event,
      });
      logNotice(["main", "sharing"], SHARING_LINK_NOTICES[event], {}, {
        id: "sharing-link",
        kind: event === "reconnected" ? "generic" : "warning",
        seconds: 8,
      });
    },
  });
  let checking = false;
  sharingLinkTimer = setInterval(() => {
    if (checking) return;
    checking = true;
    // No answer: the scene is busy or reloading. The next check tells.
    void watch.check().catch(() => {}).finally(() => checking = false);
  }, SHARING_LINK_CHECK_MS);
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
  const openXr = usesOpenXr();
  log.info("creating the {runtime} scene", { runtime: openXr ? "OpenXR" : "OpenVR" });
  const ivr = openXr
    ? null
    : resolveActorId(await PostMan.create<typeof openVrApi>("./OpenVR.ts", import.meta.url));
  log.info("creating control-plane actors");
  const wristMenu = await PostMan.create("./wristMenu.ts", import.meta.url);
  const webxr = await PostMan.create("./webxr.ts", import.meta.url);
  const agentRepl = await PostMan.create("./agentRepl.ts", import.meta.url);
  const desktopInput = await PostMan.create("../rdp/desktopInput.ts", import.meta.url);
  const desktopSource = await PostMan.create("../rdp/desktopSource.ts", import.meta.url);
  PostMan.PostMessage({ target: webxr, type: "ASSIGN_INSTANCE_SOURCE", payload: resolveActorId(desktopSource) });
  const peers = await PostMan.create("./peers.ts", import.meta.url);
  const desktopControlEnabled = getDesktopControlEnabled();
  const actors: SupervisedSceneActors = {
    ivr,
    wristMenu: resolveActorId(wristMenu),
    webxr: resolveActorId(webxr),
    agentRepl: resolveActorId(agentRepl),
    desktopInput: resolveActorId(desktopInput),
    desktopSource: resolveActorId(desktopSource),
    peers: resolveActorId(peers),
    desktopControlEnabled,
  };
  log.info("control-plane actors created");

  if (ivr) {
    PostMan.PostMessage({
      target: ivr,
      type: "ASSIGNWEBXR",
      payload: resolveActorId(webxr),
    });
  }
  PostMan.PostMessage({
    target: peers,
    type: "ASSIGNWEBXR",
    payload: webxr,
  });
  // Start the scene without OpenVR: the desktop view works with SteamVR closed,
  // and the supervisor re-starts the session with the runtime once it appears.
  if (openXr) await attachOpenXr(actors);
  else startWebXr(actors, null, null, null);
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
    target: peers,
    type: "ASSIGNSHARING",
    payload: {
      displayShare: resolveActorId(share),
      householdDesktops: resolveActorId(householdDesktops),
    },
  });

  supervisedActors = actors;
  void startMods(actors.webxr);
  void startSceneActors(actors.webxr, actors.peers);
  supervisor.running = true;
  watchSharingLink(actors);
  if (!ivr) return;
  supervisor.idle = superviseOpenVrRuntime({ ...actors, ivr }).catch((error) => {
    supLog.error("supervisor stopped: {error}", { error: messageOf(error) });
  });
}

/** Hands a new overlay host its desktop capture and puts the wrist menu in charge of it. */
function connectDisplayOverlayHost(actors: SupervisedSceneActors, displayOverlayHost: ActorId): void {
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
    payload: displayOverlayHost,
  });
}

/**
 * The OpenXR side of the supervised scene, in place of `attachOpenVrRuntime`. It attaches once and
 * stays: `openXrRenderOwner` itself waits for a runtime and headset and starts over when one goes.
 */
async function attachOpenXr(actors: SupervisedSceneActors): Promise<void> {
  const displayOverlayHost = resolveActorId(
    await PostMan.create("./displayOverlayHost.ts", import.meta.url, { worker: "process" }),
  );
  const hmd = resolveActorId(await PostMan.create("./hmd.ts", import.meta.url));
  supervisor.attachment = {
    hmd,
    displayOverlayHost,
    attachedAt: Date.now(),
    uploadedFramesAtAttach: 0,
  };
  supervisor.phase = "attached";
  supervisor.lastTransitionAt = Date.now();
  connectDisplayOverlayHost(actors, displayOverlayHost);
  startWebXr(actors, null, null, displayOverlayHost, hmd);
  // The VRChat mod's world origin reads the head from `hmd`, as with SteamVR.
  steamVrAttachedInfo = { hmd, overlay: null };
  void tellSteamVrWatchers();
}

/** Bootstrap order matters for teardown as well: SteamVR-facing actors are re-created on attach. */
async function attachOpenVrRuntime(actors: OpenVrSceneActors): Promise<void> {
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
    const displayOverlayHost = await PostMan.create(
      "./displayOverlayHost.ts",
      import.meta.url,
      { worker: "process" },
    );
    created.push(resolveActorId(displayOverlayHost));

    const attachment: OpenVrAttachment = {
      hmd: resolveActorId(hmd),
      displayOverlayHost: resolveActorId(displayOverlayHost),
      attachedAt: Date.now(),
      uploadedFramesAtAttach: (await queryWebXrStatus(actors.webxr))?.uploadedFrames ?? 0,
    };
    supervisor.attachment = attachment;
    supervisor.phase = "attached";
    supervisor.attachCount += 1;
    supervisor.lastReason = null;
    supervisor.lastTransitionAt = Date.now();
    state.ivroverlay = pointers.overlay as bigint;

    connectDisplayOverlayHost(actors, attachment.displayOverlayHost);
    startWebXr(actors, pointers, hmdDisplayFrequencyHz, attachment.displayOverlayHost);
    registerSceneActors(actors);
    // Mods put their own things in SteamVR from here (the VRChat mod: its world origin actor).
    steamVrAttachedInfo = { hmd: resolveActorId(hmd), overlay: pointers.overlay };
    void tellSteamVrWatchers();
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
  actors: OpenVrSceneActors,
  attachment: OpenVrAttachment,
  reason: string,
): Promise<void> {
  supervisor.phase = "detached";
  supervisor.lastReason = reason;
  supervisor.attachment = null;
  supLog.info("detaching OpenVR: {reason}", { reason });
  // 0. Watchers (mods) stop what they built on the interfaces, and answer.
  steamVrAttachedInfo = null;
  await tellSteamVrWatchers();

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
  const dependants = [attachment.displayOverlayHost, attachment.hmd];
  for (const id of dependants) {
    await stopActor(id);
  }
  await waitForActorsStopped(dependants);
  // 4. Now the client runtime itself can go; `TRYINIT` will build a new one.
  await callActor(actors.ivr, "RELEASE").catch((error) => {
    supLog.warning("RELEASE failed: {error}", { error: messageOf(error) });
  });
  state.ivroverlay = null;
  supervisor.detachCount += 1;
  supervisor.lastTransitionAt = Date.now();
  registerSceneActors(actors);
  supLog.info("OpenVR detached (detach #{detachCount})", { detachCount: supervisor.detachCount });
}

/** True once the runtime is unusable and the attachment has to come down. */
async function openVrLossReason(
  actors: OpenVrSceneActors,
  attachment: OpenVrAttachment,
): Promise<string | null> {
  const openvr = await queryOpenVrStatus(actors.ivr);
  supervisor.openvr = openvr;
  if (openvr == null) {
    // SteamVR closing says so (below), so this is about PetPlay: something kept it busy. Leaving
    // on the first missed answer closed PetPlay while SteamVR was running.
    const since = openVrActorUnresponsiveSince.get(actors.ivr) ?? Date.now();
    openVrActorUnresponsiveSince.set(actors.ivr, since);
    if (Date.now() - since < OPENVR_UNREACHABLE_GRACE_MS) {
      supLog.warning("openvr actor not answering; waiting before detaching");
      return null;
    }
    openVrActorUnresponsiveSince.delete(actors.ivr);
    return "openvr actor unreachable";
  }
  openVrActorUnresponsiveSince.delete(actors.ivr);
  if (openvr.runtimeQuit) return "SteamVR asked the client to quit";
  if (!openvr.ready) return `runtime released (${openvr.initError ?? "not initialized"})`;
  const watched: Array<[string, ActorId]> = [
    ["hmd", attachment.hmd],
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

async function superviseOpenVrRuntime(actors: OpenVrSceneActors): Promise<void> {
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
  const peers = await PostMan.create("./peers.ts", import.meta.url);

  clientActors.wristMenu = resolveActorId(wristMenu);
  clientActors.webxr = resolveActorId(webxr);
  clientActors.agentRepl = agentRepl ? resolveActorId(agentRepl) : null;
  clientActors.desktopInput = desktopInput;
  clientActors.peers = resolveActorId(peers);
  registerClientActors();

  PostMan.PostMessage({
    target: peers,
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
      wristMenuActor: wristMenu,
      displayOverlayHostActor: null,
      desktopInputActor: desktopInput,
      peersActor: resolveActorId(peers),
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
  if (isPhoneView()) {
    // The user's own computers, as feeds for displays.
    const computers = await PostMan.create("./remoteComputers.ts", import.meta.url);
    PostMan.PostMessage({
      target: computers,
      type: "SETUP",
      payload: { webxr: resolveActorId(webxr) },
    });
  }
  void startMods(resolveActorId(webxr));
  void startSceneActors(resolveActorId(webxr), resolveActorId(peers));
  watchSharingLink({
    webxr: resolveActorId(webxr),
    peers: resolveActorId(peers),
    desktopSource: null,
  });
}

/** Actors run from source and shared in the instance (`petplay/sceneActors.ts`). */
async function startSceneActors(webxr: ActorId, peers: ActorId) {
  try {
    const sceneActors = await PostMan.create("./sceneActors.ts", import.meta.url);
    const { instanceManager } = await callActor<{ instanceManager: ActorId | null }>(
      peers,
      "STATUS",
    );
    await PostMan.PostMessage({
      target: sceneActors,
      type: "SETUP",
      payload: { webxr, manager: instanceManager },
    }, true);
  } catch (error) {
    log.error("scene actors failed to start: {error}", { error: messageOf(error) });
  }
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
  if (getNoOpenVrEnabled() || usesOpenXr()) {
    throw new Error("Cannot spawn an OpenVR overlay with --novr or --openxr");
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

  // The VRChat mod's world origin actor, while SteamVR is attached.
  const origin = await PostMan.find("origin");
  if (origin) PostMan.PostMessage({ target: origin, type: "ADDOVERLAY", payload: overlay });

  PostMan.PostMessage({
    target: overlay,
    type: "SETOVERLAYLOCATION",
    // A metre in front of the room origin, at eye height.
    payload: { m: [[1, 0, 0, 0], [0, 1, 0, 1.5], [0, 0, 1, -1]] } as OpenVR.HmdMatrix34,
  });
  return overlay;
}

