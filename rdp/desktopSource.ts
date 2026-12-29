/**
 * desktopSource: this machine's desktop capture, as an actor. The one capture on a machine:
 * every consumer of the desktop's pixels gets them from here, so there is one portal session and
 * one restore token.
 *
 * It runs the capture helper (`CaptureHelper`: `screen-streamer`) with the outputs its consumers
 * ask for, restarting it when they change:
 * - a frame sink (`ADDFRAMESINK {port, fps, dmabufSocket?}`): a `FrameReceiver` port, RGBA frames
 *   for whoever shows them (the VR overlay host). With `dmabufSocket` (Linux) the compositor's
 *   DMA-BUFs go there instead, uncopied (`classes/ScreenCapturer/dmabufFrameReceiver.ts`), unless
 *   the encoder also takes this capture: it needs CPU pixels. The port still gets any frames the
 *   compositor delivers in shared memory;
 * - the encoder (`START {host, port}`): `petplay-media --persist` (`classes/sceneStreamMedia.ts`),
 *   VA-API H.264 served over WebTransport; `FEED` tells receivers `{host, port, fingerprint}`.
 *   Or an encoder someone else runs (`SETMEDIASOCKET {path}`, the scene stream's).
 *
 * Policy, as the overlay host had it: a helper that loses a working capture is restarted with
 * backoff (1 s doubling to 30 s, reset after a minute of running); one that never started (the
 * portal refused or was cancelled) is not, since each start would open a new picker. The next
 * consumer change (opening the desktop again) retries. Subscribers (`SUBSCRIBESTATUS`) get
 * `CAPTURESTATUS {event: "lost" | "recovered" | "unavailable", message?}`, and `{event: "picked",
 * choice}` for what the user picked: the full workspace or one display. A window or a region is
 * refused, and the picker opens again (`MAX_WRONG_PICKS` times).
 *
 * For other machines: `CONFIGURE {host, port}` sets where the encoder serves, so `START` needs no
 * payload; `SETINPUT` pairs the desktopInput that drives this desktop; `DESCRIBE` returns
 * `{machine, input, feed, screens}`. In a household (`SETHOUSEHOLD`, `classes/household.ts`) requests
 * come only as `GUARDED` with a proof, and the local-only messages are refused.
 *
 * `LAYOUT` returns the monitors as crops of the capture (`workspaceDisplays.ts`).
 *
 * The encoder: on Linux the helper publishes into `petplay-media`'s media socket, one feed of the
 * whole workspace. On Windows each monitor is its own feed: `petplay-media capture-wgc` captures
 * one monitor itself (`classes/wgcMediaFeed.ts`), all on the GPU, on `port + index`, and its feed
 * also carries an iroh share `code`. `DESCRIBE` lists them as `screens`, with the rectangle each
 * covers on the virtual desktop (input `region`s); `START`, `FEED` and `STOP` take `{monitor}`,
 * without it the configured one. Frame sinks work wherever the helper does.
 *
 * Audio: `AUDIO` starts the machine's sound (every app but VRChat and PetPlay: Windows'
 * `WgcMediaFeed.audio`, Linux's PipeWire `LinuxAudioShare`) on `port + 100` if it is not running
 * and returns its feed; `STOPAUDIO` ends it. `DESCRIBE` says `audio: true` where it can.
 */
import { requireLocalActor } from "../classes/sharedScene/localActor.ts";
import { FeedLeases } from "../classes/sharedScene/feedLeases.ts";
import { type ActorId, actorState, type Message, PostMan, System } from "../submodules/stageforge/mod.ts";
import { join } from "@std/path";
import { DesktopMediaFeed } from "../classes/sceneStreamMedia.ts";
import { regionOf, WgcMediaFeed, wgcMonitors } from "./classes/wgcMediaFeed.ts";
import {
  ensureScreenStreamer,
  linuxWaylandEnv,
} from "./classes/screenStreamerActor.ts";
import {
  type AtlasLayoutEvent,
  focusCapturableWindow,
  listCapturableWindows,
  resizeCapturableWindow,
  WindowAtlas,
  type WindowInfo,
  WindowMediaFeed,
} from "./classes/windowCapture.ts";
import { linuxAudioAvailable, LinuxAudioShare } from "./classes/linuxAudioShare.ts";
import {
  type CaptureSession,
  findNestedPlasmaSession,
  nestedPlasmaDiscoveryEnabled,
} from "../classes/ScreenCapturer/nestedPlasmaSession.ts";
import { shouldRetryCaptureFailure } from "../classes/ScreenCapturer/captureFailurePolicy.ts";
import { CaptureHelper } from "../classes/ScreenCapturer/captureHelper.ts";
import { clampCaptureFps, DEFAULT_CAPTURE_FPS } from "../classes/ScreenCapturer/scclass.ts";
import {
  screenStreamerPath,
  stopStaleScreenStreamer,
} from "../classes/ScreenCapturer/screenStreamerPath.ts";
import { screencastRestoreTokenPath } from "../classes/ScreenCapturer/restoreTokenPath.ts";
import { configDir } from "../classes/appPaths.ts";
import { guardedDispatch, HouseholdGuard, refuseWhenGuarded } from "./classes/household.ts";
import {
  type SnapshotDone,
  snapshotDone,
  type SnapshotRequest,
  takeSnapshot,
} from "./classes/sourceSnapshots.ts";
import {
  capturedOutputs,
  type CaptureChoice,
  captureChoiceOf,
  type PickedSource,
} from "../classes/environment/captureChoice.ts";
import {
  isGnomeSession,
  loadWorkspaceOutputs,
  type WorkspaceOutput,
  workspaceOutputsFromKscreen,
} from "../classes/environment/workspaceDisplays.ts";
import type { SharedDisplayWorldPose } from "../classes/worldOrigin.ts";

export type SourceRequest = {
  /** Where receivers reach the encoder: 127.0.0.1, or this machine's tailnet address. */
  host: string;
  port: number;
  fps?: number;
  bitrate?: number;
  /** Windows: the monitor to capture (`capture-wgc --list` index). */
  monitor?: number;
  /** Capture a single window by id (KWin UUID on KDE, HWND hex on Windows). */
  window?: string;
  /** Also announce an iroh share code (Linux; Windows feeds always do). */
  share?: boolean;
};

export type { WindowInfo };

/**
 * Where receivers reach the encoder: its pinned WebTransport listener, and on Windows also an
 * iroh share `code`, which native receivers prefer (it passes firewalls).
 */
export type FeedInfo = {
  host: string;
  port: number;
  fingerprint: string;
  code?: string;
  /** True when the encoder can also answer WebRTC H.264 SDP offers (`WEBRTC_OFFER`). */
  webrtc?: boolean;
  /** Optional shared stream key (e.g. a per-machine GPU atlas) to deduplicate browser streams. */
  streamId?: string;
  /** Native pixel size of this window inside its atlas slot. */
  srcSize?: { width: number; height: number };
  /** Optional crop rect (normalized 0..1) when backed by a multi-window atlas. */
  crop?: { x: number; y: number; width: number; height: number };
};
/** One monitor a Windows machine offers as its own feed. */
export type ScreenInfo = {
  index: number;
  name: string;
  width: number;
  height: number;
  primary: boolean;
  /** Its rectangle on the virtual desktop, as fractions: where its input positions go. */
  region: { x: number; y: number; width: number; height: number };
  /** Offered by a sharer (`petplay/displayShare.ts`): whether viewers may drive it. */
  input?: boolean;
  /** Offered by a sharer: pose of this display in right-handed VRChat world space. */
  worldPose?: SharedDisplayWorldPose;
};
export type SharedWindowInfo = {
  id: string;
  title: string;
  app: string;
  width: number;
  height: number;
  region?: { x: number; y: number; width: number; height: number };
  /** Offered by a sharer (`petplay/displayShare.ts`): whether viewers may drive it. */
  input?: boolean;
  /** Offered by a sharer: pose of this display in right-handed VRChat world space. */
  worldPose?: SharedDisplayWorldPose;
};
export type DesktopDescription = {
  machine: string;
  kind?: "desktop" | "vrchat";
  input: string | null;
  feed: FeedInfo | null;
  /**
   * Windows: every monitor, each its own feed. Absent: one feed of the whole workspace. From a
   * sharer, only the shared ones; empty: nothing is shared.
   */
  screens?: ScreenInfo[];
  /** Individual windows shared by this machine (`petplay/displayShare.ts`). */
  windows?: SharedWindowInfo[];
  /** A sharer's whole workspace (no `screens`): whether viewers may drive it. */
  wholeInput?: boolean;
  /** A sharer's whole workspace (no `screens`): display pose in right-handed VRChat world space. */
  wholeWorldPose?: SharedDisplayWorldPose;
  /** The machine's sound can be had (`AUDIO`). */
  audio?: boolean;
};
export type CaptureStatus =
  | { event: "requesting" | "lost" | "recovered" | "unavailable"; message?: string }
  /** What the user picked in the portal's dialog. */
  | { event: "picked"; choice: CaptureChoice };

/** `RESETCAPTURE`: the picker opens now, was open already, or opens with the next capture. */
export type CaptureResetResult = "asking" | "already-asking" | "next-time";

const RESTART_MIN_MS = 1_000;
const RESTART_MAX_MS = 30_000;
const STABLE_MS = 60_000;

const state = actorState({
  name: "desktopSource",
  capturing: false,
  captureSession: "inherited" as "inherited" | "nested-plasma",
  captureStarted: false,
  capturePid: null as number | null,
  captureArgs: null as CaptureArgs | null,
  /** The last helper never started; waiting for a consumer change to try again. */
  refused: false,
  captureRestarts: 0,
  captureRetryAt: null as number | null,
  encoderRestarts: 0,
  lastError: null as string | null,
  /** The configured monitor's feed (the only one on Linux). */
  feed: null as FeedInfo | null,
  /** Every running feed, by monitor. */
  feeds: {} as Record<string, FeedInfo>,
});

type CaptureArgs = {
  framePort: number | null;
  frameDmabufSocket: string | null;
  dxgiShared: boolean;
  dxgiAdapter: number | null;
  mediaSocket: string | null;
  fps: number;
};

/** Consumers. */
let frameSink: {
  port: number;
  fps: number;
  dmabufSocket: string | null;
  dxgiShared: boolean;
  dxgiAdapter: number | null;
} | null = null;
let externalMediaSocket: string | null = Deno.env.get("PETPLAY_DESKTOP_MEDIA_SOCKET") || null;
let feedDefaults: SourceRequest | null = null;
let pairedInput: string | null = null;
const guard = new HouseholdGuard();
/** Running feeds by monitor; Linux monitor 0 is the whole workspace. */
type Running = { encoder: DesktopMediaFeed | WgcMediaFeed; request: SourceRequest; info: FeedInfo };
const running = new Map<number, Running>();
/** Linux KDE single-monitor feeds keyed by monitor index (`screens[index]`), using `stream_output`. */
type OutputFeed = { name: string; encoder: DesktopMediaFeed; info: FeedInfo };
const outputFeeds = new Map<number, OutputFeed>();
const startingOutputFeeds = new Map<number, Promise<FeedInfo>>();
const OUTPUT_PORT_OFFSET = 10;
/** Running per-window feeds keyed by window id (Windows WGC, or Linux fallback). */
const windowFeeds = new Map<string, { feed: WindowMediaFeed; port: number }>();
/** Receivers of window frames by capture id: each has a capture, and so a rate, of its own. */
const windowFrameSinks = new Map<
  string,
  { window: string; port: number; fps: number; retryTimer: ReturnType<typeof setTimeout> | null }
>();
const windowSinkId = (window: string, port: number) => `win-sink:${port}:${window}`;
const startingWindows = new Map<string, Promise<FeedInfo>>();
const resizingWindows = new Set<string>();

async function startWindowFrameSink(windowId: string, port: number, fps: number): Promise<void> {
  const streamer = await ensureScreenStreamer();
  await PostMan.PostMessage({
    target: streamer,
    type: "START_CAPTURE",
    payload: {
      id: windowSinkId(windowId, port),
      target: { kind: "window", window: windowId },
      framePort: port,
      fps,
    },
  }, true);
}
const WINDOW_PORT_OFFSET = 200;
const ATLAS_PORT_OFFSET = 190;
let nextWindowSlot = 0;
let atlas: WindowAtlas | null = null;
let startingAtlas: Promise<WindowAtlas> | null = null;

function notifyAtlasLayout(layout: AtlasLayoutEvent): void {
  const slots: Record<string, { crop: FeedInfo["crop"]; srcSize: { width: number; height: number } }> = {};
  for (const [winId, s] of Object.entries(layout.slots)) {
    slots[winId] = { crop: s.crop, srcSize: { width: s.srcW, height: s.srcH } };
  }
  for (const target of endSubscribers) {
    try {
      PostMan.PostMessage({
        target,
        type: "ATLAS_UPDATED",
        payload: { source: state.id, slots },
      });
    } catch {
      endSubscribers.delete(target);
    }
  }
}

async function ensureAtlas(host: string, basePort: number, fps?: number): Promise<WindowAtlas> {
  if (atlas) return atlas;
  if (startingAtlas) return await startingAtlas;
  startingAtlas = WindowAtlas.start({
    host,
    port: basePort + ATLAS_PORT_OFFSET,
    fps: fps ?? 30,
    subscriber: state.id,
  }).then((started) => {
    atlas = started;
    started.onLayout = (layout) => notifyAtlasLayout(layout);
    started.onWindowExited = (windowId) => {
      if (!resizingWindows.has(windowId)) notifyFeedEnded(windowId);
    };
    return started;
  }).finally(() => {
    startingAtlas = null;
  });
  return await startingAtlas;
}

function startWindowFeed(payload: Partial<SourceRequest> & { window: string }): Promise<FeedInfo> {
  const windowId = payload.window;
  if (Deno.build.os === "linux") {
    if (atlas?.hasWindow(windowId)) return Promise.resolve(atlas.feedInfoFor(windowId));
    const pending = startingWindows.get(windowId);
    if (pending) return pending;
    const host = payload.host ?? feedDefaults?.host;
    const basePort = payload.port ?? feedDefaults?.port;
    if (typeof host !== "string" || !Number.isInteger(basePort)) {
      return Promise.reject(new Error("START {window} needs {host, port}, or CONFIGURE first"));
    }
    const starting = (async () => {
      const a = await ensureAtlas(host, basePort as number, payload.fps ?? feedDefaults?.fps);
      return await a.addWindow(windowId, payload.fps ?? feedDefaults?.fps ?? 30);
    })().finally(() => startingWindows.delete(windowId));
    startingWindows.set(windowId, starting);
    return starting;
  }

  const existing = windowFeeds.get(windowId);
  if (existing) return Promise.resolve(existing.feed.info);
  const pending = startingWindows.get(windowId);
  if (pending) return pending;
  const host = payload.host ?? feedDefaults?.host;
  const basePort = payload.port ?? feedDefaults?.port;
  if (typeof host !== "string" || !Number.isInteger(basePort)) {
    return Promise.reject(new Error("START {window} needs {host, port}, or CONFIGURE first"));
  }
  const usedPorts = new Set([...windowFeeds.values()].map((v) => v.port));
  let port = (basePort as number) + WINDOW_PORT_OFFSET + (nextWindowSlot++ % 50);
  while (usedPorts.has(port)) port += 2;
  const starting = (async () => {
    const feed = await WindowMediaFeed.start({
      windowId,
      host,
      port,
      fps: payload.fps ?? feedDefaults?.fps,
      bitrate: payload.bitrate ?? feedDefaults?.bitrate,
      share: payload.share || guard.active,
    });
    const entry = { feed, port };
    windowFeeds.set(windowId, entry);
    void feed.exited.then(() => {
      if (windowFeeds.get(windowId) === entry) {
        windowFeeds.delete(windowId);
        if (!resizingWindows.has(windowId)) notifyFeedEnded(windowId);
      }
    });
    return feed.info;
  })().finally(() => startingWindows.delete(windowId));
  startingWindows.set(windowId, starting);
  return starting;
}

async function resizeWindowAndRestart(
  windowId: string,
  width: number,
  height: number,
): Promise<{ window: WindowInfo | null; feed: FeedInfo | null }> {
  // With GPU Atlas active on Linux, resizing the host window needs NO encoder or WebRTC restart:
  // screen-streamer keeps streaming on the same socket and atlas updates crop + srcSize live!
  if (atlas?.hasWindow(windowId)) {
    await resizeCapturableWindow(windowId, width, height);
    await sleep(100);
    const list = await listCapturableWindows().catch(() => []);
    const updated = list.find((w) => w.id === windowId) ?? null;
    return { window: updated, feed: atlas.feedInfoFor(windowId) };
  }
  const wasRunning = windowFeeds.has(windowId);
  resizingWindows.add(windowId);
  try {
    if (wasRunning) await stopWindowFeed(windowId);
    await resizeCapturableWindow(windowId, width, height);
    await sleep(120);
    const list = await listCapturableWindows().catch(() => []);
    const updated = list.find((w) => w.id === windowId) ?? null;
    const feed = wasRunning && updated
      ? await startWindowFeed({ window: windowId }).catch((err) => {
        state.lastError = `resize restart ${windowId}: ${err}`;
        return null;
      })
      : null;
    return { window: updated, feed };
  } finally {
    resizingWindows.delete(windowId);
  }
}

async function stopWindowFeed(windowId?: string): Promise<void> {
  if (atlas) {
    if (windowId !== undefined) {
      await atlas.removeWindow(windowId);
      if (atlas.windowCount === 0) {
        const toStop = atlas;
        atlas = null;
        await toStop.stop();
      }
    } else {
      const toStop = atlas;
      atlas = null;
      await toStop.stop();
    }
  }
  const entries = windowId !== undefined
    ? (windowFeeds.has(windowId) ? [[windowId, windowFeeds.get(windowId)!] as const] : [])
    : [...windowFeeds.entries()];
  for (const [id] of entries) windowFeeds.delete(id);
  await Promise.all(entries.map(([, e]) => e.feed.stop()));
}
let screens: ScreenInfo[] | null = null;
/** The machine's sound: its feed, or the start in progress. */
let audio: { encoder: WgcMediaFeed | LinuxAudioShare; info: FeedInfo } | null = null;
/** Linux: whether PipeWire's tools are here (checked once). */
let canShareAudio: Promise<boolean> | null = null;
function audioAvailable(): Promise<boolean> {
  if (Deno.build.os === "windows") return Promise.resolve(true);
  return canShareAudio ??= linuxAudioAvailable();
}
let audioStarting: Promise<FeedInfo> | null = null;
/** Counts the stops, for a start still in progress when one comes. */
let audioStops = 0;
/** Ports above the monitors' feeds. */
const AUDIO_PORT_OFFSET = 100;

function startAudio(where?: { host?: string; port?: number } | null): Promise<FeedInfo | null> {
  if (Deno.build.os !== "windows" && Deno.build.os !== "linux") return Promise.resolve(null);
  if (audio) return Promise.resolve(audio.info);
  if (audioStarting) return audioStarting;
  const defaults = where?.host && Number.isInteger(where.port) ? where : feedDefaults;
  if (!defaults || typeof defaults.host !== "string" || !Number.isInteger(defaults.port)) {
    return Promise.reject(new Error("AUDIO needs CONFIGURE first"));
  }
  const host = defaults.host as string;
  const port = (defaults.port as number) + AUDIO_PORT_OFFSET;
  const stops = audioStops;
  audioStarting = (async () => {
    const encoder = Deno.build.os === "windows"
      ? await WgcMediaFeed.audio({ host, port })
      : await LinuxAudioShare.start({ host, port });
    if (stops !== audioStops) {
      await encoder.stop();
      throw new Error("sound sharing was stopped");
    }
    const started = {
      encoder,
      info: { host, port, fingerprint: encoder.info.fingerprint, code: encoder.info.code },
    };
    audio = started;
    // An exit leaves no feed; the next AUDIO starts another.
    void encoder.exited.then(() => {
      if (audio === started) audio = null;
    });
    return started.info;
  })().finally(() => audioStarting = null);
  return audioStarting;
}

async function stopAudio(): Promise<void> {
  audioStops++;
  const running = audio;
  audio = null;
  await running?.encoder.stop();
}
const subscribers = new Set<string>();
const endSubscribers = new Set<string>();

function notifyFeedEnded(windowId?: string): void {
  for (const target of endSubscribers) {
    try {
      PostMan.PostMessage({
        target,
        type: "FEED_ENDED",
        payload: { source: state.id, ...(windowId ? { window: windowId } : {}) },
      });
    } catch {
      endSubscribers.delete(target);
    }
  }
}

let helper: CaptureHelper | null = null;
let actorCaptureArgs: CaptureArgs | null = null;
let workspaceCaptureActor: ActorId | null = null;
let captureSession: CaptureSession | null = null;
let workspaceStreamer: ActorId | null = null;
let sessionTimer: ReturnType<typeof setInterval> | null = null;

async function refreshCaptureSession(): Promise<void> {
  if (shuttingDown) return;
  const next = findNestedPlasmaSession();
  if (next?.key === captureSession?.key) return;
  // Serialize with consumer changes and shutdown; don't disturb a pending portal on each poll.
  applying = applying.then(async () => {
    if (shuttingDown || next?.key === captureSession?.key) return;
    workspaceCaptureActor = null;
    const old = workspaceStreamer;
    workspaceStreamer = null;
    if (actorCaptureArgs) {
      const actor = old ?? await ensureScreenStreamer();
      actorCaptureArgs = null;
      await PostMan.PostMessage({
        target: actor, type: "STOP_CAPTURE", payload: { id: "workspace" },
      }, true);
    }
    if (old) {
      await PostMan.PostMessage({
        target: System, type: "SHUTDOWN_ACTOR", payload: { actorId: old },
      }, true);
    }
    captureSession = next;
    state.captureSession = next ? "nested-plasma" : "inherited";
    state.refused = false;
    screens = null;
    restartDelay = RESTART_MIN_MS;
    recovering = false;
    state.lastError = null;
    console.log(
      `[desktopSource] capture session changed to ${state.captureSession}` +
        (next ? ` (${next.env.XDG_RUNTIME_DIR}/${next.env.WAYLAND_DISPLAY})` : ""),
    );
    await apply();
  }).catch((error) => {
    state.lastError = String(error);
    console.warn("[desktopSource] capture session handoff failed:", error);
  });
  await applying;
}

async function ensureWorkspaceStreamer(): Promise<ActorId> {
  if (!captureSession) return await ensureScreenStreamer();
  // Keep the shared input/window actor registered first; generic callers discover it by name.
  await ensureScreenStreamer();
  return workspaceStreamer ??= await PostMan.PostMessage({
    target: System,
    type: "CREATE_NATIVE",
    payload: { cmd: screenStreamerPath(), env: captureSession.env },
  }, true) as ActorId;
}
let applying: Promise<void> = Promise.resolve();

function useLegacyHelperOverride(): boolean {
  const override = Deno.env.get("PETPLAY_SCREEN_STREAMER");
  return Boolean(override && !override.endsWith("screen-streamer"));
}
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let restartDelay = RESTART_MIN_MS;
let startedAt = 0;
let recovering = false;
let shuttingDown = false;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const PICK_HINT = "Pick Full Workspace or one display";
const MAX_WRONG_PICKS = 3;
/** Windows and regions picked in a row. */
let wrongPicks = 0;
let captureChoice: CaptureChoice | null = null;

/** The portal's answer, once its capture runs. */
async function capturePicked(picked: PickedSource): Promise<void> {
  const capture = actorCaptureArgs;
  // GNOME's displays are not read from the desktop yet.
  const known = captureSession || !isGnomeSession();
  const choice = captureChoiceOf(picked, known ? await loadWholeWorkspaceOutputs() : []);
  if (!capture || actorCaptureArgs !== capture) return;
  if (choice) {
    wrongPicks = 0;
    captureChoice = choice;
    notify({ event: "picked", choice });
    return;
  }
  wrongPicks++;
  console.warn(`[desktopSource] a window or a region was picked (${wrongPicks}): not supported`);
  if (wrongPicks < MAX_WRONG_PICKS) {
    await resetCaptureSelection();
    return;
  }
  wrongPicks = 0;
  await forgetCaptureSelection();
  state.refused = true;
  state.lastError = `PetPlay can't use a window or a region. ${PICK_HINT}.`;
  notify({ event: "unavailable", message: state.lastError });
}

function notify(status: CaptureStatus): void {
  for (const target of subscribers) {
    try {
      PostMan.PostMessage({ target, type: "CAPTURESTATUS", payload: status });
    } catch {
      subscribers.delete(target);
    }
  }
}

function wanted(): CaptureArgs | null {
  const linux = running.get(0);
  const mediaSocket = linux?.encoder.socketPath ?? externalMediaSocket;
  if (!frameSink && !mediaSocket) return null;
  const fps = Math.max(frameSink?.fps ?? 0, linux?.request.fps ?? 0) || DEFAULT_CAPTURE_FPS;
  return {
    framePort: frameSink?.port ?? null,
    // The encoder publisher copies CPU pixels, so it and DMA-BUF frames exclude each other.
    frameDmabufSocket: mediaSocket ? null : frameSink?.dmabufSocket ?? null,
    dxgiShared: Deno.build.os === "windows" && Boolean(frameSink?.dxgiShared),
    dxgiAdapter: Deno.build.os === "windows" ? (frameSink?.dxgiAdapter ?? null) : null,
    mediaSocket,
    fps: clampCaptureFps(fps),
  };
}

/** A consumer changed: retry even after a refusal, and bring the helper in line. */
function consumersChanged(): Promise<void> {
  state.refused = false;
  restartDelay = RESTART_MIN_MS;
  return reconcile();
}

function reconcile(): Promise<void> {
  applying = applying.then(apply).catch((error) => {
    state.lastError = String(error);
  });
  return applying;
}

async function stopWorkspaceCapture(): Promise<void> {
  if (actorCaptureArgs) {
    workspaceCaptureActor = null;
    actorCaptureArgs = null;
    const streamer = await ensureWorkspaceStreamer().catch(() => null);
    if (streamer) {
      await PostMan.PostMessage({
        target: streamer,
        type: "STOP_CAPTURE",
        payload: { id: "workspace" },
      }, true).catch(() => {});
    }
  }
  const current = helper;
  if (current) {
    helper = null;
    await current.stop();
  }
}

async function removeRestoreToken(): Promise<void> {
  await Deno.remove(
    screencastRestoreTokenPath({
      nestedPlasma: Boolean(captureSession) && !useLegacyHelperOverride(),
    }),
  ).catch((error) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  });
}

/** Stops the capture and forgets what it showed. */
function forgetCaptureSelection(): Promise<void> {
  const stopped = applying.then(async () => {
    await stopWorkspaceCapture();
    state.capturing = false;
    state.captureStarted = false;
    recovering = false;
    // After the stop, so that the old capture cannot write its token again.
    await removeRestoreToken();
  });
  // Capture starts again even when the token could not be removed.
  applying = stopped.catch(() => {});
  return stopped;
}

/**
 * Forget which screens the user picked (the portal restore token of the session captured now) and
 * ask again. Returns once the old capture is stopped, not when the picker is answered: the native
 * actor's START_CAPTURE reply waits for that.
 */
async function resetCaptureSelection(): Promise<CaptureResetResult> {
  if (Deno.build.os !== "linux") throw new Error("only Linux remembers the captured screens");
  // `applying` waits for an open picker, and a second one would only confuse.
  if (state.capturing && !state.captureStarted) {
    await removeRestoreToken();
    return "already-asking";
  }
  const stopped = forgetCaptureSelection();
  void consumersChanged();
  await stopped;
  return wanted() ? "asking" : "next-time";
}

async function apply(): Promise<void> {
  state.captureRetryAt = null;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  const want = shuttingDown ? null : wanted();
  if (!useLegacyHelperOverride()) {
    if (
      actorCaptureArgs && want &&
      actorCaptureArgs.framePort === want.framePort &&
      actorCaptureArgs.frameDmabufSocket === want.frameDmabufSocket &&
      actorCaptureArgs.dxgiShared === want.dxgiShared &&
      actorCaptureArgs.dxgiAdapter === want.dxgiAdapter &&
      actorCaptureArgs.mediaSocket === want.mediaSocket &&
      actorCaptureArgs.fps === want.fps
    ) return;
    await stopWorkspaceCapture();
    state.capturing = false;
    state.captureStarted = false;
    state.capturePid = null;
    state.captureArgs = want;
    if (!want || state.refused) return;
    try {
      const streamer = await ensureWorkspaceStreamer();
      // Install before START_CAPTURE: a fast portal refusal can arrive before its RPC reply.
      workspaceCaptureActor = streamer;
      actorCaptureArgs = want;
      state.capturing = true;
      if (!recovering) {
        notify({
          event: "requesting",
          message: wrongPicks > 0
            ? `PetPlay can't use a window or a region. ${PICK_HINT}.`
            : captureSession
            ? `Waiting for KDE screen sharing. ${PICK_HINT} in the Plasma desktop.`
            : `Waiting for desktop capture. ${PICK_HINT} if the screen-sharing request appears.`,
        });
      }
      await PostMan.PostMessage({
        target: streamer,
        type: "START_CAPTURE",
        payload: {
          id: "workspace",
          target: { kind: "workspace" },
          ...(want.framePort != null ? { framePort: want.framePort } : {}),
          ...(want.frameDmabufSocket ? { frameDmabufSocket: want.frameDmabufSocket } : {}),
          ...(want.dxgiShared ? { dxgiShared: true } : {}),
          ...(want.dxgiAdapter != null ? { dxgiAdapter: want.dxgiAdapter } : {}),
          ...(want.mediaSocket ? { mediaSocket: want.mediaSocket } : {}),
          fps: want.fps,
          tokenPath: screencastRestoreTokenPath({ nestedPlasma: Boolean(captureSession) }),
          subscriber: state.id,
        },
      }, true);
    } catch (error) {
      workspaceCaptureActor = null;
      actorCaptureArgs = null;
      state.capturing = false;
      state.captureStarted = false;
      const msg = String(error);
      state.lastError = msg;
      captureFailure(msg, false);
    }
    return;
  }

  const current = helper;
  if (
    current && want && current.framePort === want.framePort &&
    current.mediaSocket === want.mediaSocket && current.fps === want.fps
  ) return;
  await stopWorkspaceCapture();
  state.capturing = false;
  state.captureStarted = false;
  state.capturePid = null;
  state.captureArgs = want;
  if (!want || state.refused) return;
  await stopStaleScreenStreamer();
  const started = new CaptureHelper({
    executablePath: screenStreamerPath(),
    fps: want.fps,
    tokenPath: screencastRestoreTokenPath(),
    framePort: want.framePort,
    mediaSocket: want.mediaSocket,
    // As the overlay host logged it: progress, portal messages, the reason for an exit.
    // Suppress the per-second FPS ticker by default (set PETPLAY_CAPTURE_FPS_LOG=1 to see it).
    log: (line) => {
      if (Deno.env.get("PETPLAY_CAPTURE_FPS_LOG") !== "1" && line.includes("FPS:")) return;
      console.log(`[desktopSource] ${line}`);
    },
    onStarted: () => {
      if (helper !== started) return;
      state.captureStarted = true;
      state.lastError = null;
      state.captureRetryAt = null;
      startedAt = performance.now();
      if (recovering) {
        recovering = false;
        notify({ event: "recovered" });
      }
    },
  });
  helper = started;
  state.capturing = true;
  state.capturePid = started.pid;
  void started.exited.then((status) => onExit(started, status));
}

function onExit(exited: CaptureHelper, status: Deno.CommandStatus): void {
  if (helper !== exited || shuttingDown) return; // stopped on purpose
  helper = null;
  state.capturing = false;
  state.capturePid = null;
  const message = `screen-streamer exited (code=${status.code})` +
    (exited.lastError ? `: ${exited.lastError}` : "");
  state.lastError = message;
  captureFailure(exited.lastError ?? message, exited.started);
}

/** A pending picker is left alone. Only an ended request can enter this retry path. */
function captureFailure(message: string, hadStarted: boolean): void {
  state.lastError = message;
  state.captureStarted = false;
  if (!shouldRetryCaptureFailure(message, hadStarted)) {
    state.refused = true;
    recovering = false;
    state.captureRetryAt = null;
    notify({ event: "unavailable", message });
    return;
  }
  state.refused = false;
  if (!recovering) notify({ event: "lost", message });
  recovering = true;
  if (hadStarted && performance.now() - startedAt > STABLE_MS) restartDelay = RESTART_MIN_MS;
  const delay = restartDelay;
  restartDelay = Math.min(RESTART_MAX_MS, restartDelay * 2);
  if (restartTimer) clearTimeout(restartTimer);
  state.captureRetryAt = Date.now() + delay;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    state.captureRetryAt = null;
    if (shuttingDown || !wanted()) return;
    state.captureRestarts++;
    void reconcile();
  }, delay);
}

function monitorOf(payload?: { monitor?: unknown } | null): number {
  if (Deno.build.os !== "windows") return 0;
  const monitor = payload?.monitor ?? feedDefaults?.monitor ?? 0;
  if (!Number.isInteger(monitor) || (monitor as number) < 0) throw new Error("monitor is an index");
  return monitor as number;
}

function publishFeeds(): void {
  state.feeds = Object.fromEntries([...running].map(([monitor, r]) => [monitor, r.info]));
  state.feed = running.get(monitorOf(null))?.info ?? null;
}

async function startEncoder(
  monitor: number,
  request: SourceRequest,
  socketPath?: string,
): Promise<Running> {
  const encoder = Deno.build.os === "windows"
    ? await WgcMediaFeed.start({
      host: request.host,
      // One listener per monitor.
      port: request.port + monitor,
      monitor,
      fps: request.fps,
      bitrate: request.bitrate,
    })
    : await DesktopMediaFeed.start({
      host: request.host,
      port: request.port,
      fps: request.fps,
      bitrate: request.bitrate,
      socketPath,
      // A household feed also gets a share code: the Windows receiver takes nothing else, and
      // it reaches past NATs and firewalls.
      share: request.share || guard.active,
      actorFeedId: `desktop-${monitor}`,
      subscriber: state.id,
    });
  const hasWebRtc = ("webrtc" in encoder.info && Boolean(encoder.info.webrtc)) ||
    ("webrtcOfferUrl" in encoder.info && Boolean(encoder.info.webrtcOfferUrl));
  const started: Running = {
    encoder,
    request,
    info: {
      host: request.host,
      port: encoder.info.port,
      fingerprint: encoder.info.fingerprint,
      ...(encoder.info.code ? { code: encoder.info.code } : {}),
      ...(hasWebRtc ? { webrtc: true } : {}),
    },
  };
  running.set(monitor, started);
  publishFeeds();
  void superviseEncoder(monitor, started);
  return started;
}

async function superviseEncoder(monitor: number, feed: Running): Promise<void> {
  await feed.encoder.exited;
  let delay = 1000;
  while (!shuttingDown && running.get(monitor) === feed) {
    state.lastError = `encoder ${monitor} exited: ${feed.encoder.log.at(-1) ?? ""}`;
    await sleep(delay);
    if (shuttingDown || running.get(monitor) !== feed) return;
    try {
      // Same socket path, so the capture helper finds the replacement on the same socket.
      const reuseSocket = feed.encoder instanceof DesktopMediaFeed
        ? feed.encoder.socketPath
        : undefined;
      await startEncoder(monitor, feed.request, reuseSocket);
      state.encoderRestarts++;
      return;
    } catch (error) {
      state.lastError = String(error);
      delay = Math.min(30_000, delay * 2);
    }
  }
}

/** Stop one monitor's feed, or every feed. */
async function stopFeed(monitor?: number): Promise<void> {
  const stopping = [...running].filter(([m]) => monitor === undefined || m === monitor);
  for (const [m] of stopping) running.delete(m);
  publishFeeds();
  await consumersChanged();
  await Promise.all(stopping.map(([, r]) => r.encoder.stop()));
}

const startingFeeds = new Map<number, Promise<FeedInfo>>();

/** The monitors as crops of the captured picture. */
async function loadCaptureWorkspaceOutputs(): Promise<WorkspaceOutput[]> {
  return capturedOutputs(await loadWholeWorkspaceOutputs(), captureChoice ?? {});
}

/** The monitors as crops of the full workspace. */
async function loadWholeWorkspaceOutputs(session = captureSession): Promise<WorkspaceOutput[]> {
  if (Deno.build.os !== "linux") return await loadWorkspaceOutputs();
  let outputs = session ? [] : await loadWorkspaceOutputs();
  if (!outputs.length) {
    try {
      const res = await new Deno.Command("kscreen-doctor", {
        args: ["-j"],
        env: session?.env ?? linuxWaylandEnv(),
        stdout: "piped",
        stderr: "null",
      }).output();
      if (res.success) {
        outputs = workspaceOutputsFromKscreen(JSON.parse(new TextDecoder().decode(res.stdout)));
      }
    } catch {
      // ignore
    }
  }
  return outputs;
}

async function loadLinuxScreens(): Promise<ScreenInfo[]> {
  // Per-output encoder feeds still use the shared native actor's inherited session.
  return (await loadWholeWorkspaceOutputs(null)).map((o, index) => ({
    index,
    name: o.name,
    width: Math.round(o.logicalWidth),
    height: Math.round(o.logicalHeight),
    primary: index === 0,
    region: o.crop,
  }));
}

async function startLinuxOutputFeed(
  monitor: number,
  payload?: Partial<SourceRequest> | null,
): Promise<FeedInfo> {
  const existing = outputFeeds.get(monitor);
  if (existing) return existing.info;
  const pending = startingOutputFeeds.get(monitor);
  if (pending) return await pending;
  const currentScreens = screens ?? await loadLinuxScreens();
  screens = currentScreens;
  const screen = currentScreens.find((s) => s.index === monitor);
  if (!screen) throw new Error(`unknown KDE monitor index ${monitor}`);

  const host = payload?.host ?? feedDefaults?.host;
  const basePort = payload?.port ?? feedDefaults?.port;
  if (typeof host !== "string" || !Number.isInteger(basePort)) {
    return Promise.reject(new Error("START {monitor} needs {host, port}, or CONFIGURE first"));
  }
  const fps = payload?.fps ?? feedDefaults?.fps ?? 30;
  const starting = (async () => {
    const encoder = await DesktopMediaFeed.start({
      host,
      port: (basePort as number) + OUTPUT_PORT_OFFSET + monitor,
      fps,
      bitrate: payload?.bitrate ?? feedDefaults?.bitrate,
      share: payload?.share || guard.active,
      actorFeedId: `output-${monitor}`,
      subscriber: state.id,
    });
    const streamer = await ensureScreenStreamer();
    await PostMan.PostMessage({
      target: streamer,
      type: "START_CAPTURE",
      payload: {
        id: `out:${screen.name}`,
        target: { kind: "output", output: screen.name },
        mediaSocket: encoder.socketPath,
        fps,
        subscriber: state.id,
      },
    }, true);
    const info: FeedInfo = {
      host,
      port: encoder.info.port,
      fingerprint: encoder.info.fingerprint,
      ...(encoder.info.code ? { code: encoder.info.code } : {}),
      ...(encoder.info.webrtc ? { webrtc: true } : {}),
    };
    outputFeeds.set(monitor, { name: screen.name, encoder, info });
    return info;
  })().finally(() => startingOutputFeeds.delete(monitor));
  startingOutputFeeds.set(monitor, starting);
  return await starting;
}

async function stopLinuxOutputFeed(monitor?: number): Promise<void> {
  const entries = monitor !== undefined
    ? (outputFeeds.has(monitor) ? [[monitor, outputFeeds.get(monitor)!] as const] : [])
    : [...outputFeeds.entries()];
  for (const [m] of entries) outputFeeds.delete(m);
  const streamer = entries.length > 0 ? await ensureScreenStreamer().catch(() => null) : null;
  await Promise.all(entries.map(async ([, entry]) => {
    if (streamer) {
      await PostMan.PostMessage({
        target: streamer,
        type: "STOP_CAPTURE",
        payload: { id: `out:${entry.name}` },
      }, true).catch(() => {});
    }
    await entry.encoder.stop();
  }));
}

function startFeed(payload?: Partial<SourceRequest>): Promise<FeedInfo> {
  if (Deno.build.os !== "linux" && Deno.build.os !== "windows") {
    return Promise.reject(new Error(`desktopSource has no encoder on ${Deno.build.os}`));
  }
  // On Linux, an explicit `monitor` index captures just that single KDE output via `stream_output`
  // (so unshared monitors never leave the GPU). Omitting `monitor` captures the whole workspace.
  if (Deno.build.os === "linux" && Number.isInteger(payload?.monitor)) {
    return startLinuxOutputFeed(payload!.monitor as number, payload);
  }
  const monitor = monitorOf(payload);
  const current = running.get(monitor);
  if (current) return Promise.resolve(current.info);
  const pending = startingFeeds.get(monitor);
  if (pending) return pending;
  const request = { ...feedDefaults, ...payload, monitor } as SourceRequest;
  if (typeof request.host !== "string" || !Number.isInteger(request.port)) {
    return Promise.reject(new Error("START needs {host, port}, or CONFIGURE first"));
  }
  feedDefaults ??= {
    host: request.host,
    port: request.port,
    fps: request.fps,
    bitrate: request.bitrate,
  };
  shuttingDown = false;
  const starting = (async () => {
    const started = await startEncoder(monitor, request);
    await consumersChanged();
    return started.info;
  })().finally(() => startingFeeds.delete(monitor));
  startingFeeds.set(monitor, starting);
  return starting;
}

async function describe(): Promise<DesktopDescription> {
  if (Deno.build.os === "windows" && !screens) {
    try {
      const monitors = await wgcMonitors();
      screens = monitors.map((m) => ({
        index: m.index,
        name: m.name.replace(/^\\\\\.\\/, ""),
        width: m.width,
        height: m.height,
        primary: m.primary,
        region: regionOf(m, monitors),
      }));
    } catch (error) {
      state.lastError = String(error);
    }
  } else if (Deno.build.os === "linux" && !screens) {
    try {
      const linuxScreens = await loadLinuxScreens();
      if (linuxScreens.length > 0) screens = linuxScreens;
    } catch (error) {
      state.lastError = String(error);
    }
  }
  return {
    machine: Deno.hostname(),
    kind: "desktop",
    input: pairedInput,
    feed: state.feed,
    ...(screens ? { screens } : {}),
    ...(await audioAvailable() ? { audio: true } : {}),
  };
}

type FeedRequest = Partial<SourceRequest> | null | undefined;
const feedLeases = new FeedLeases<FeedRequest, FeedInfo>(
  request => request?.window ? `window:${request.window}` : Deno.build.os === "linux" && Number.isInteger(request?.monitor) ? `output:${request!.monitor}` : `monitor:${monitorOf(request)}`,
  request => request?.window ? startWindowFeed(request as Partial<SourceRequest> & { window: string }) : startFeed(request ?? undefined),
  async request => {
    if (request?.window) await stopWindowFeed(request.window);
    else if (Deno.build.os === "linux" && Number.isInteger(request?.monitor)) await stopLinuxOutputFeed(request!.monitor);
    else await stopFeed(monitorOf(request));
  },
);

new PostMan(
  state,
  {
    __INIT__: async () => {
      if (nestedPlasmaDiscoveryEnabled() && !useLegacyHelperOverride()) {
        await refreshCaptureSession();
        sessionTimer = setInterval(() => { void refreshCaptureSession(); }, 2_000);
      }
    },
    /** Notifications pushed from the native `screenStreamer` StageForge actor. */
    CAPTURE_STARTED: (
      payload: { id?: string; picked?: PickedSource | null } | null,
      message: Message,
    ) => {
      if (payload?.id === "workspace" && message.address.fm === workspaceCaptureActor && actorCaptureArgs) {
        state.captureStarted = true;
        state.lastError = null;
        state.captureRetryAt = null;
        startedAt = performance.now();
        if (recovering) {
          recovering = false;
          notify({ event: "recovered" });
        }
        if (payload.picked) {
          void capturePicked(payload.picked).catch((error) =>
            console.warn("[desktopSource] could not tell what was picked:", error)
          );
        }
      }
      return true;
    },
    /** Windows DXGI zero-copy frame notification from `screenStreamer` -> relay to display hosts. */
    DXGI_FRAME: (
      payload: { id?: string; handle?: string; width?: number; height?: number; sequence?: number } | null,
      message: Message,
    ) => {
      if (payload?.id === "workspace" && message.address.fm === workspaceCaptureActor) {
        for (const target of subscribers) {
          try {
            PostMan.PostMessage({ target, type: "DXGI_FRAME", payload });
          } catch {
            subscribers.delete(target);
          }
        }
      }
      return true;
    },
    SNAPSHOT_DONE: (payload: SnapshotDone | null) => {
      snapshotDone(payload);
      return true;
    },
    CAPTURE_ENDED: (payload: { id?: string; error?: string | null } | null, message: Message) => {
      const id = payload?.id ?? "";
      // Old-session notifications must not change the new capture's state.
      if (id === "workspace" && message.address.fm !== workspaceCaptureActor) return true;
      if (id.startsWith("win:")) {
        atlas?.handleCaptureEnded(id.slice(4));
        return true;
      }
      if (id.startsWith("win-sink:") && !shuttingDown) {
        const sink = windowFrameSinks.get(id);
        if (sink && payload?.error?.startsWith("frame socket connect")) {
          // The receiver is gone (one that is alive keeps listening): its owner crashed.
          if (sink.retryTimer != null) clearTimeout(sink.retryTimer);
          windowFrameSinks.delete(id);
        } else if (sink && sink.retryTimer == null) {
          sink.retryTimer = setTimeout(() => {
            sink.retryTimer = null;
            if (shuttingDown || windowFrameSinks.get(id) !== sink) return;
            void startWindowFrameSink(sink.window, sink.port, sink.fps).catch((err) => {
              console.warn(`[desktopSource] restart ${id} failed:`, err);
            });
          }, 500);
        }
        return true;
      }
      if (id === "workspace" && actorCaptureArgs && !shuttingDown) {
        actorCaptureArgs = null;
        state.capturing = false;
        const message = payload?.error ?? "workspace capture ended";
        state.lastError = message;
        captureFailure(message, state.captureStarted);
      }
      return true;
    },
    __HEALTH__: () => ({
      ...state,
      frameSink,
      windowSinks: [...windowFrameSinks.keys()],
      externalMediaSocket,
      subscribers: [...subscribers],
      captureChoice,
      lastHelperError: helper?.lastError ?? null,
      workspaceStreamer,
      workspaceCaptureActor,
      capturePhase: !wanted() ? "idle" : state.captureStarted ? "streaming" : state.refused ? "needs-user-retry"
        : state.captureRetryAt != null ? "waiting-for-service" : state.capturing ? "requesting" : "idle",
      captureSessionRuntime: captureSession?.env.XDG_RUNTIME_DIR ?? null,
      captureSessionWaylandDisplay: captureSession?.env.WAYLAND_DISPLAY ?? null,
    }),
    /**
     * Stream RGBA frames to this `FrameReceiver` port (one sink; a new one replaces it), or the
     * compositor's DMA-BUFs to `dmabufSocket` when the capture can deliver them.
     */
    ADDFRAMESINK: refuseWhenGuarded(guard, async (
      payload: {
        port: number;
        fps?: number;
        dmabufSocket?: string | null;
        dxgiShared?: boolean;
        dxgiAdapter?: number | null;
      },
    ) => {
      if (!Number.isInteger(payload?.port) || payload.port <= 0) {
        throw new Error("ADDFRAMESINK needs {port}");
      }
      frameSink = {
        port: payload.port,
        fps: clampCaptureFps(payload.fps ?? DEFAULT_CAPTURE_FPS),
        dmabufSocket: Deno.build.os === "linux" && typeof payload.dmabufSocket === "string" &&
            payload.dmabufSocket
          ? payload.dmabufSocket
          : null,
        dxgiShared: Deno.build.os === "windows" && Boolean(payload.dxgiShared),
        dxgiAdapter: Deno.build.os === "windows" && typeof payload.dxgiAdapter === "number" &&
            Number.isInteger(payload.dxgiAdapter) && payload.dxgiAdapter >= 0
          ? payload.dxgiAdapter
          : null,
      };
      await consumersChanged();
      return { ...state };
    }),
    REMOVEFRAMESINK: refuseWhenGuarded(guard, async (payload: { port: number }) => {
      if (frameSink && frameSink.port === payload?.port) {
        frameSink = null;
        await reconcile();
      }
      return true;
    }),
    /** Publish to an encoder someone else runs (null stops). The own feed (`START`) wins. */
    SETMEDIASOCKET: refuseWhenGuarded(guard, async (payload: { path: string | null }) => {
      externalMediaSocket = typeof payload?.path === "string" && payload.path ? payload.path : null;
      await consumersChanged();
      return { ...state };
    }),
    SUBSCRIBESTATUS: refuseWhenGuarded(guard, (actor: string) => {
      if (typeof actor === "string") {
        subscribers.add(actor);
        if (captureChoice) {
          PostMan.PostMessage({
            target: actor,
            type: "CAPTURESTATUS",
            payload: { event: "picked", choice: captureChoice } satisfies CaptureStatus,
          });
        }
      }
      return true;
    }),
    SUBSCRIBE_END: refuseWhenGuarded(guard, (payload: { actor?: string } | string) => {
      const actor = typeof payload === "string" ? payload : payload?.actor;
      if (typeof actor === "string" && actor) endSubscribers.add(actor);
      return true;
    }),
    /** Where the encoder serves when `START` comes without a payload. */
    CONFIGURE: refuseWhenGuarded(guard, (payload: SourceRequest) => {
      feedDefaults = { ...payload };
      return true;
    }),
    /** The desktopInput that drives this desktop, for `DESCRIBE`. */
    SETINPUT: refuseWhenGuarded(guard, (actor: string | null) => {
      pairedInput = typeof actor === "string" ? actor : null;
      return true;
    }),
    /** Join the household: its topic, and proofs from here on. Once, after the above. */
    SETHOUSEHOLD: refuseWhenGuarded(guard, async (payload: { secret: string; topic: string }) => {
      await guard.enable(payload.secret, state.id);
      PostMan.setTopic(payload.topic);
      return true;
    }),
    DESCRIBE: refuseWhenGuarded(guard, describe),
    GUARDED: guardedDispatch(guard, {
      DESCRIBE: describe,
      START: payload => feedLeases.legacyStart(payload as FeedRequest),
      FEED: (payload) => {
        const p = payload as { monitor?: number; window?: string } | null;
        if (typeof p?.window === "string" && p.window) {
          if (atlas?.hasWindow(p.window)) { feedLeases.retainLegacy(p); return atlas.feedInfoFor(p.window); }
          const feed = windowFeeds.get(p.window)?.feed.info ?? null; if (feed) feedLeases.retainLegacy(p); return feed;
        }
        if (Deno.build.os === "linux" && Number.isInteger(p?.monitor)) {
          const feed = outputFeeds.get(p!.monitor as number)?.info ?? null; if (feed) feedLeases.retainLegacy(p); return feed;
        }
        const feed = running.get(monitorOf(p))?.info ?? null; if (feed) feedLeases.retainLegacy(p); return feed;
      },
      STOP: async payload => {
        const request = payload as FeedRequest;
        await feedLeases.legacyStop(request, !request?.window && !Number.isInteger(request?.monitor));
        return true;
      },
      LISTWINDOWS: () => listCapturableWindows(),
      FOCUSWINDOW: async (payload) => {
        const id = (payload as { window?: unknown } | null)?.window;
        if (typeof id !== "string" || !id) throw new Error("FOCUSWINDOW needs {window}");
        await focusCapturableWindow(id);
        return true;
      },
      RESIZEWINDOW: async (payload) => {
        const p = payload as { window?: unknown; width?: unknown; height?: unknown } | null;
        if (
          typeof p?.window !== "string" || !p.window ||
          typeof p.width !== "number" || typeof p.height !== "number"
        ) {
          throw new Error("RESIZEWINDOW needs {window, width, height}");
        }
        return await resizeWindowAndRestart(p.window, p.width, p.height);
      },
      LAYOUT: () => loadCaptureWorkspaceOutputs(),
      AUDIO: () => startAudio(),
      STOPAUDIO: async () => {
        await stopAudio();
        return true;
      },
      WEBRTC_OFFER: async (payload) => {
        const p = payload as { sdp?: unknown; monitor?: number; window?: string } | null;
        if (typeof p?.sdp !== "string" || !p.sdp) throw new Error("WEBRTC_OFFER needs {sdp}");
        if (typeof p.window === "string" && p.window) {
          if (atlas?.hasWindow(p.window)) {
            return { sdp: await atlas.acceptWebRtcOffer(p.sdp) };
          }
          const wf = windowFeeds.get(p.window);
          if (!wf) throw new Error(`no running window feed for ${p.window}`);
          return { sdp: await wf.feed.acceptWebRtcOffer(p.sdp) };
        }
        if (Deno.build.os === "linux" && Number.isInteger(p.monitor)) {
          const of = outputFeeds.get(p.monitor as number);
          if (!of) throw new Error(`no running monitor feed for ${p.monitor}`);
          return { sdp: await of.encoder.acceptWebRtcOffer(p.sdp) };
        }
        const feed = running.get(monitorOf(p));
        if (!feed) throw new Error("no running feed for WebRTC offer");
        return { sdp: await feed.encoder.acceptWebRtcOffer(p.sdp) };
      },
      SUBSCRIBE_END: (payload) => {
        const actor = typeof payload === "string"
          ? payload
          : (payload as { actor?: unknown } | null)?.actor;
        if (typeof actor === "string" && actor) endSubscribers.add(actor);
        return true;
      },
    }),
    /** Start the encoder feed; returns where receivers reach it. */
    ACQUIRE_INSTANCE_FEED: async (payload: { lease: string; request: Partial<SourceRequest> }, message: import("../submodules/stageforge/mod.ts").Message) => {
      await requireLocalActor(message);
      if (typeof payload?.lease !== "string" || !payload.lease) throw new Error("Feed lease required");
      return feedLeases.acquire(payload.lease, payload.request);
    },
    /** Linux: forget the picked screens and open the portal's picker again. */
    RESETCAPTURE: async (_: unknown, message: Message) => {
      await requireLocalActor(message);
      wrongPicks = 0;
      return await resetCaptureSelection();
    },
    /** Ends all video and sound, so that share codes given out before stop working. */
    REVOKE_FEEDS: async (_: unknown, message: import("../submodules/stageforge/mod.ts").Message) => {
      await requireLocalActor(message);
      await Promise.all([stopAudio(), feedLeases.revokeAll()]);
      return true;
    },
    RELEASE_INSTANCE_FEED: async (payload: { lease: string }, message: import("../submodules/stageforge/mod.ts").Message) => { await requireLocalActor(message); await feedLeases.release(payload.lease); return true; },
    START: refuseWhenGuarded(guard, (payload?: Partial<SourceRequest>) => feedLeases.legacyStart(payload)),
    FEED: refuseWhenGuarded(
      guard,
      (payload?: { monitor?: number; window?: string } | null): FeedInfo | null => {
        if (typeof payload?.window === "string" && payload.window) {
          if (atlas?.hasWindow(payload.window)) { feedLeases.retainLegacy(payload); return atlas.feedInfoFor(payload.window); }
          const feed = windowFeeds.get(payload.window)?.feed.info ?? null; if (feed) feedLeases.retainLegacy(payload); return feed;
        }
        if (Deno.build.os === "linux" && Number.isInteger(payload?.monitor)) {
          const feed = outputFeeds.get(payload!.monitor as number)?.info ?? null; if (feed) feedLeases.retainLegacy(payload); return feed;
        }
        const feed = running.get(monitorOf(payload))?.info ?? null; if (feed) feedLeases.retainLegacy(payload); return feed;
      },
    ),
    /**
     * Local window raw BGRA frame sink via `screen-streamer` (Linux KDE Wayland and Windows WGC).
     * A window can have several, told apart by port. Mods use `classes/watchWindow.ts`.
     */
    ADDWINDOWFRAMESINK: refuseWhenGuarded(
      guard,
      async (payload: { window: string; port: number; fps?: number }) => {
        if (Deno.build.os !== "linux" && Deno.build.os !== "windows") {
          throw new Error(`ADDWINDOWFRAMESINK is not supported on ${Deno.build.os}`);
        }
        if (typeof payload?.window !== "string" || !payload.window || !Number.isInteger(payload.port)) {
          throw new Error("ADDWINDOWFRAMESINK needs {window, port}");
        }
        const fps = clampCaptureFps(payload.fps ?? DEFAULT_CAPTURE_FPS);
        const { window, port } = payload;
        const id = windowSinkId(window, port);
        const prev = windowFrameSinks.get(id);
        if (prev?.retryTimer != null) clearTimeout(prev.retryTimer);
        const sink = { window, port, fps, retryTimer: null };
        windowFrameSinks.set(id, sink);
        try {
          await startWindowFrameSink(window, port, fps);
        } catch (error) {
          if (windowFrameSinks.get(id) === sink) windowFrameSinks.delete(id);
          throw error;
        }
        return true;
      },
    ),
    REMOVEWINDOWFRAMESINK: refuseWhenGuarded(
      guard,
      async (payload: { window: string; port: number }) => {
        if (
          (Deno.build.os !== "linux" && Deno.build.os !== "windows") ||
          typeof payload?.window !== "string" || !payload.window || !Number.isInteger(payload.port)
        ) {
          return false;
        }
        const id = windowSinkId(payload.window, payload.port);
        const prev = windowFrameSinks.get(id);
        if (prev?.retryTimer != null) clearTimeout(prev.retryTimer);
        windowFrameSinks.delete(id);
        const streamer = await ensureScreenStreamer().catch(() => null);
        if (!streamer) return false;
        await PostMan.PostMessage({
          target: streamer,
          type: "STOP_CAPTURE",
          payload: { id },
        }, true).catch(() => {});
        return true;
      },
    ),
    /** List capturable windows on this machine (KDE Plasma Wayland or Windows). */
    LISTWINDOWS: refuseWhenGuarded(
      guard,
      (payload?: { regions?: boolean } | null): Promise<WindowInfo[]> =>
        listCapturableWindows(payload?.regions ?? true),
    ),
    /** Write a small still picture of a window or monitor to a PNG file; returns its size. */
    SNAPSHOT: refuseWhenGuarded(guard, (payload: SnapshotRequest) => takeSnapshot(payload)),
    /** Focus and unminimize a window on this machine. */
    FOCUSWINDOW: refuseWhenGuarded(guard, async (payload: { window: string }) => {
      if (typeof payload?.window !== "string" || !payload.window) {
        throw new Error("FOCUSWINDOW needs {window}");
      }
      await focusCapturableWindow(payload.window);
      return true;
    }),
    /** Resize a window on this machine (KDE Plasma 6 Wayland) and restart its encoder at the new size. */
    RESIZEWINDOW: refuseWhenGuarded(
      guard,
      async (
        payload: { window: string; width: number; height: number },
      ): Promise<{ window: WindowInfo | null; feed: FeedInfo | null }> => {
        if (
          typeof payload?.window !== "string" || !payload.window ||
          typeof payload.width !== "number" || typeof payload.height !== "number"
        ) {
          throw new Error("RESIZEWINDOW needs {window, width, height}");
        }
        return await resizeWindowAndRestart(payload.window, payload.width, payload.height);
      },
    ),
    /** Exchange a browser WebRTC SDP offer for the running encoder's ICE-lite SDP answer. */
    WEBRTC_OFFER: refuseWhenGuarded(
      guard,
      async (
        payload: { sdp: string; monitor?: number; window?: string },
      ): Promise<{ sdp: string }> => {
        if (typeof payload?.sdp !== "string" || !payload.sdp) {
          throw new Error("WEBRTC_OFFER needs {sdp}");
        }
        if (typeof payload.window === "string" && payload.window) {
          if (atlas?.hasWindow(payload.window)) {
            return { sdp: await atlas.acceptWebRtcOffer(payload.sdp) };
          }
          const wf = windowFeeds.get(payload.window);
          if (!wf) throw new Error(`no running window feed for ${payload.window}`);
          return { sdp: await wf.feed.acceptWebRtcOffer(payload.sdp) };
        }
        const feed = running.get(monitorOf(payload));
        if (!feed) throw new Error("no running feed for WebRTC offer");
        return { sdp: await feed.encoder.acceptWebRtcOffer(payload.sdp) };
      },
    ),
    /** The machine's sound (Windows): start it if needed, at `{host, port}` + 100 or CONFIGURE's. */
    AUDIO: refuseWhenGuarded(guard, (payload?: { host?: string; port?: number } | null) =>
      startAudio(payload)),
    STOPAUDIO: refuseWhenGuarded(guard, async () => {
      await stopAudio();
      return true;
    }),
    /** The monitors, as crops of the capture: KDE, Windows, or GNOME (hardcoded for now). */
    LAYOUT: refuseWhenGuarded(guard, (): Promise<WorkspaceOutput[]> => loadCaptureWorkspaceOutputs()),
    /** Stop a monitor's feed (`{monitor}`), or every feed; frame sinks keep capturing. */
    STOP: refuseWhenGuarded(guard, async (payload?: { monitor?: number; window?: string } | null) => {
      await feedLeases.legacyStop(payload, !payload?.window && !Number.isInteger(payload?.monitor));
      return true;
    }),
    /** Pushed by `petplayMedia@*` when the GPU window atlas recomputes slot crops. */
    ATLAS_LAYOUT: (payload: { id?: string; layout?: AtlasLayoutEvent }) => {
      if (payload?.layout && atlas) {
        atlas.handleLayout(payload.layout);
      }
      return true;
    },
    /** Pushed by `petplayMedia@*` if a hosted socket feed exits unexpectedly. */
    FEED_ENDED: (payload: { id?: string }) => {
      const id = payload?.id;
      if (!id) return true;
      if (id.startsWith("desktop-")) {
        const mon = Number(id.slice("desktop-".length));
        const feed = running.get(mon);
        if (feed && feed.encoder instanceof DesktopMediaFeed) {
          feed.encoder.notifyActorEnded();
        }
      } else if (id.startsWith("output-")) {
        const mon = Number(id.slice("output-".length));
        const of = outputFeeds.get(mon);
        if (of) of.encoder.notifyActorEnded();
      }
      return true;
    },
    __SHUTDOWN__: async () => {
      shuttingDown = true;
      if (sessionTimer) clearInterval(sessionTimer);
      sessionTimer = null;
      frameSink = null;
      await stopAudio();
      await stopWindowFeed();
      await stopLinuxOutputFeed();
      await stopFeed();
      await applying;
      if (workspaceStreamer) {
        await PostMan.PostMessage({
          target: System, type: "SHUTDOWN_ACTOR", payload: { actorId: workspaceStreamer },
        }, true);
        workspaceStreamer = null;
      }
    },
  } as const,
);
