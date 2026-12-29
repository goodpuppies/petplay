import { type ActorId, IPCWorker, PostalService, setWorkerChildArgs } from "../submodules/stageforge/mod.ts";
import { join } from "@std/path";
import { RESTART_NOTICE_ID, RestartNeeded } from "../classes/restartNeeded.ts";
import { childProcessArgs } from "../classes/childModule.ts";
import { logsDir, tempDir } from "../classes/appPaths.ts";
import {
  getLogConfig,
  getPetplayLogger,
  initLogging,
  LOG_JSONL_ENABLED_ENV,
  LOG_JSONL_PATH_ENV,
  resetLogLevels,
  setLogLevel,
} from "../classes/logging.ts";
import { asyncPrompt, createTemp, destroyTemp, ensuredenodir, wait } from "../classes/utils.ts";
import { exitProcess } from "../classes/exitProcess.ts";
import { listenForProcessExitRequests, RESTART_EXIT_CODE } from "../classes/processExitRequest.ts";
import {
  hotReloadNotice,
  type HudMessage,
  TOASTER_CHANNEL,
  type ToasterChannelData,
} from "../classes/toasterTypes.ts";
import { claimCrashRestart, writeRestartMark } from "../classes/restart.ts";
import { RESTARTING_NOTICE } from "../classes/updateNotices.ts";
import { watchLogParent } from "../classes/runLog.ts";
import { friendsCodeFunctions } from "../classes/friendsCode.ts";
import { loadSettings } from "../classes/settings.ts";
import { claimSingleInstance } from "../classes/singleInstance.ts";
import { ACTOR_SOURCES, modWorkerModule } from "../classes/mods/workerErrors.ts";
import { releaseWindowsSyntheticDisplayMouseState } from "../classes/environment/displayInstance/mouse.ts";
import { releaseWindowsSyntheticKeyboardState } from "../classes/environment/keyboard/win32SystemKeyboard.ts";

const EXIT_STABILIZE_MS = 3000;
const RESTART_REMINDER_MS = 5_000;
/** How long the headset may take to say whether it shows a notice. */
const HUD_ANSWER_MS = 500;
/** Time to read "Restarting PetPlay" before the picture goes. */
const RESTART_NOTICE_MS = 1500;
/** Topic server (submodules/petplayserver), deployed on ldeploy; override with PETPLAY_TOPIC_URL. */
const STAGEFORGE_SIGNALING_URL = Deno.env.get("PETPLAY_TOPIC_URL") ?? "wss://topic.petplay.fi";

/**
 * Boots the server: temp dir, supervision, actors, and the optional stdin bridge.
 *
 * `interactive` is the entry's `import.meta.main`, so only a directly started process reads stdin.
 */
export async function startPetplayServer(
  options: { interactive: boolean },
): Promise<void> {
  if (
    Deno.env.get(LOG_JSONL_ENABLED_ENV) !== "0" &&
    !Deno.env.get(LOG_JSONL_PATH_ENV)
  ) {
    Deno.env.set(LOG_JSONL_PATH_ENV, join(logsDir(), "current.jsonl"));
  }
  initLogging({ actor: "host" });
  const log = getPetplayLogger("host");

  // Before an update can replace the file (classes/restart.ts).
  const launchedFrom = Deno.execPath();
  if (
    Deno.build.os === "linux" && Deno.build.arch === "aarch64" &&
    !Deno.env.get("DENO_GLFW_PATH")
  ) {
    // @gfx/dwm bundles x86-64 GLFW. Let the loader find native GLFW on
    // both Frame (/usr/lib) and multiarch distributions such as Ubuntu.
    Deno.env.set("DENO_GLFW_PATH", "libglfw.so.3");
  }
  if (Deno.build.os === "linux" && Deno.env.get("ENABLE_GAMESCOPE_WSI") == null) {
    // PetPlay's Raylib context is a hidden 1x1 offscreen window for SteamVR overlays, never a
    // Gamescope game window. Under nested Plasma on Steam Frame, inherited GAMESCOPE_WAYLAND_DISPLAY
    // causes Gamescope's Vulkan WSI layer to hook Mesa Zink's non-Gamescope swapchain, fail with an
    // error dialog, and hang during CloseWindow().
    Deno.env.set("ENABLE_GAMESCOPE_WSI", "0");
  }
  if (
    Deno.build.os === "linux" &&
    !Deno.env.get("DISPLAY") &&
    !Deno.env.get("WAYLAND_DISPLAY")
  ) {
    // When launched over SSH or from SteamVR without display env vars (e.g. Steam Frame),
    // Raylib/GLFW still needs a display server to create its hidden 1x1 GL context.
    const runtimeDir = Deno.env.get("XDG_RUNTIME_DIR");
    const exists = (p: string): boolean => {
      try {
        Deno.statSync(p);
        return true;
      } catch {
        return false;
      }
    };
    if (exists("/tmp/.X11-unix/X0")) {
      Deno.env.set("DISPLAY", ":0");
    } else if (runtimeDir && exists(`${runtimeDir}/wayland-0`)) {
      Deno.env.set("WAYLAND_DISPLAY", "wayland-0");
    } else if (runtimeDir && exists(`${runtimeDir}/gamescope-0`)) {
      Deno.env.set("WAYLAND_DISPLAY", "gamescope-0");
    }
  }
  ensuredenodir();
  const singleInstance = await claimSingleInstance({
    log: (message) => log.info("{message}", { message }),
  });
  createTemp();
  log.info("Press Ctrl-C to close");

  /**
   * On by default (`stageforgeNetworking: true` in `settings.json`). Disable in Settings (Peer
   * Networking), with `--no-stageforge-networking`, or with `PETPLAY_STAGEFORGE_NETWORKING=0`.
   * `--stageforge-networking` and `PETPLAY_STAGEFORGE_NETWORKING=1` force it on. A windowless
   * `--novr` server is a test: it would meet the user's own PetPlay and friends in their name, so
   * it stays offline unless forced.
   */
  function isStageforgeNetworkingEnabled(): boolean {
    const env = Deno.env.get("PETPLAY_STAGEFORGE_NETWORKING");
    if (Deno.args.includes("--no-stageforge-networking") || env === "0") return false;
    if (Deno.args.includes("--stageforge-networking") || env === "1") return true;
    if (Deno.args.includes("--novr") && !Deno.args.includes("--desktop")) return false;
    return loadSettings().stageforgeNetworking;
  }

  let petplayExiting = false;

  function tryBeginExit(): boolean {
    if (petplayExiting) {
      return false;
    }
    petplayExiting = true;
    return true;
  }

  /**
   * Shared teardown: keyboard reset, stabilization delay, temp cleanup.
   * Used by both clean and fatal exit; does not log or `Deno.exit`.
   */
  async function petplaySharedShutdown(): Promise<void> {
    // Stop the root's supervision loop first: it would otherwise start another
    // OpenVR attach/detach pass against actors that are being torn down.
    const rootActorId = postalservice.getRootActorId();
    if (rootActorId != null) {
      try {
        await Promise.race([
          postalservice.PostMessage({
            target: rootActorId,
            type: "PREPARESHUTDOWN",
            payload: null,
          }, true),
          wait(3_000),
        ]);
      } catch {
        // Best effort: teardown must not depend on a live root.
      }
    }
    // Run native teardown sequentially, keeping in-process workers idle until exitProcess
    // while terminating IPC child processes cleanly.
    await postalservice.shutdownAll({
      reason: "process-exit",
      timeoutMs: 5_000,
      terminate: false,
      bestEffort: true,
      final: true,
    });
    await disableStageforgeNetworking("process-exit");
    if (Deno.build.os === "windows") {
      await releaseWindowsSyntheticDisplayMouseState();
      await releaseWindowsSyntheticKeyboardState();
    }
    await wait(EXIT_STABILIZE_MS);
    destroyTemp();
    singleInstance.release();
  }

  /**
   * Normal shutdown (e.g. Ctrl+C): shared teardown, WOOF, `exitProcess(0)`. With `restart`, PetPlay
   * starts again afterwards (classes/restart.ts): the logging parent does it on
   * `RESTART_EXIT_CODE`, otherwise this process starts the new executable before it exits.
   */
  async function petplayDefaultExit(restart = false): Promise<void> {
    if (!tryBeginExit()) {
      return;
    }
    try {
      await petplaySharedShutdown();
      log.info(restart ? "restarting! WOOF~" : "exit! WOOF~", { restart });
    } catch (e) {
      log.error("default exit error: {error}", { error: e });
    }
    if (restart) {
      writeRestartMark();
      if (Deno.env.get("PETPLAY_LOG_PARENT_PID")) exitProcess(RESTART_EXIT_CODE);
      if (Deno.build.standalone) {
        try {
          const { spawnDetachedRestart } = await import("../classes/restart.ts");
          spawnDetachedRestart(launchedFrom);
        } catch (e) {
          log.error("restart failed; start PetPlay again by hand: {error}", { error: e });
        }
      }
    }
    exitProcess(0);
  }

  /**
   * Worker or unrecoverable host error: log, shared teardown, then start again under a logging
   * parent, unless it crashed shortly before too. Extend here later
   * (subprocess teardown, extra diagnostics, crash reports, etc.).
   */
  async function petplayFatalExit(reason: unknown): Promise<void> {
    if (!tryBeginExit()) {
      return;
    }
    try {
      log.fatal("fatal exit: {reason}", { reason });
      // Future: subprocess / child actor teardown, extended logging, …
      await petplaySharedShutdown();
    } catch (e) {
      log.error("fatal exit cleanup error: {error}", { error: e });
    }
    if (Deno.env.get("PETPLAY_LOG_PARENT_PID") && claimCrashRestart()) {
      log.warning("restarting after a crash");
      writeRestartMark(undefined, undefined, true);
      exitProcess(RESTART_EXIT_CODE);
    }
    exitProcess(1);
  }

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    try {
      Deno.addSignalListener(signal, () => {
        log.info("received {signal}; shutting down", { signal });
        void petplayDefaultExit();
      });
    } catch {
      // SIGTERM is not available on every supported platform.
    }
  }

  watchLogParent(() => {
    log.info("logging parent exited; shutting down");
    void petplayDefaultExit();
  });
  listenForProcessExitRequests((reason, restart, fatal) => {
    if (fatal) {
      log.fatal("fatal worker error: {reason}; crashing out", { reason });
      void petplayFatalExit(reason);
      return;
    }
    log.info("{action} requested: {reason}; shutting down", {
      action: restart ? "restart" : "exit",
      reason,
      restart,
    });
    if (!restart) return void petplayDefaultExit();
    // The headset loses PetPlay for a while: say why first.
    void showOnHud(postalservice, RESTARTING_NOTICE)
      .then((shown) => shown ? wait(RESTART_NOTICE_MS) : undefined)
      .finally(() => petplayDefaultExit(true));
  });

  const devExitAfterArg = Deno.args.find((arg) => arg.startsWith("--dev-exit-after-ms="));
  if (devExitAfterArg) {
    const delayMs = Number(devExitAfterArg.split("=", 2)[1]);
    if (!Number.isFinite(delayMs) || delayMs < 1_000) {
      throw new Error(`Invalid ${devExitAfterArg}; expected at least 1000ms`);
    }
    log.info("clean exit scheduled in {delayMs}ms", { delayMs });
    setTimeout(() => void petplayDefaultExit(), delayMs);
  }

  function isRecoverableDisplayOverlayHostWorkerError(ev: ErrorEvent): boolean {
    const message = String(ev.error ?? ev.message ?? "");
    const lower = message.toLowerCase();
    if (lower.includes('in worker "./displayoverlayhost.ts"')) {
      return true;
    }
    if (lower.includes("displayoverlayhost.ts")) {
      return true;
    }
    if (lower.includes("failed to initialize glfw")) {
      return true;
    }
    if (lower.includes("glfw3_v3-4-0.dll") && lower.includes("access is denied")) {
      return true;
    }
    return false;
  }

  /**
   * SteamVR-facing workers in supervised mode. `main` keeps the process alive
   * across SteamVR coming and going, so a death among these is a detach/reattach
   * for the supervisor rather than a reason to take the whole session down. The
   * `--novr` path never creates them, so it keeps the fatal policy.
   */
  const OPENVR_FACING_WORKER_MARKERS = [
    "./openvr.ts",
    "./hmd.ts",
    "./vrcorigin.ts",
    "./vrcorigincamera.ts",
    "./displayoverlayhost.ts",
    // `IPCWorker` child exits (the display overlay host) surface twice: the
    // transport that carried the actor dies first, then the exit itself. Carries
    // no script name either way.
    "transport failed",
    "ipcworker child exited",
  ];

  function isRecoverableSupervisedOpenVrWorkerError(ev: ErrorEvent): boolean {
    if (Deno.args.includes("--novr")) {
      return false;
    }
    const message = String(ev.error ?? ev.message ?? "").toLowerCase();
    return OPENVR_FACING_WORKER_MARKERS.some((marker) => message.includes(marker));
  }

  PostalService.onActorWorkerError = (ev, workerUrl) => {
    if (isRecoverableDisplayOverlayHostWorkerError(ev)) {
      log.warning("recoverable worker error ignored: {error}", { error: ev.error ?? ev.message });
      return;
    }
    // A mod's worker failing takes down that mod, not PetPlay.
    const modModule = modWorkerModule(workerUrl, String(ev.error ?? ev.message ?? ""));
    if (modModule != null) {
      ev.preventDefault?.();
      log.error("mod worker {module} failed; PetPlay keeps running: {error}", {
        module: modModule,
        error: ev.error ?? ev.message,
      });
      return;
    }
    if (isRecoverableSupervisedOpenVrWorkerError(ev)) {
      log.warning("SteamVR worker error ignored (supervisor will reattach): {error}", {
        error: ev.error ?? ev.message,
      });
      return;
    }
    void petplayFatalExit(ev.error ?? ev.message);
  };

  const stageforgeNetworkingEnabled = isStageforgeNetworkingEnabled();
  const postalservice = new PostalService();
  postalservice.registerWorker("process", IPCWorker);
  postalservice.actorSourceRoot = join(tempDir(), `run-${Deno.pid}`, ACTOR_SOURCES);
  // `{ worker: "process" }` actors (the display overlay host, the decoupled desktop view) are
  // separate processes: a compiled build reaches them by dispatching itself, a checkout through the
  // Deno CLI. See [childModule](../classes/childModule.ts).
  setWorkerChildArgs(childProcessArgs);

  PostalService.performanceLoggingActive = false;

  let activeIroh:
    | {
      stop(): Promise<void>;
      connections(): import("../classes/irohCarrier.ts").IrohConnectionInfo[];
    }
    | null = null;
  let networkingEnabled = false;

  async function enableStageforgeNetworking(): Promise<boolean> {
    if (networkingEnabled) return true;
    log.info("Stageforge networking enabled ({signalingUrl})", {
      signalingUrl: STAGEFORGE_SIGNALING_URL,
    });
    const { irohCarrier } = await import("../classes/irohCarrier.ts");
    const { petplayRemotePolicy } = await import("../classes/remotePolicy.ts");
    const carrier = irohCarrier();
    activeIroh = carrier;
    networkingEnabled = true;
    postalservice.setRemotePolicy(petplayRemotePolicy());
    postalservice.registerRemoteCarrier(carrier);
    postalservice.initSignalingClient(STAGEFORGE_SIGNALING_URL);
    return true;
  }

  async function disableStageforgeNetworking(reason = "disabled"): Promise<boolean> {
    if (!networkingEnabled && !activeIroh) return false;
    networkingEnabled = false;
    postalservice.closeRemote(reason);
    const carrier = activeIroh;
    activeIroh = null;
    await carrier?.stop().catch(() => {});
    log.info("Stageforge networking disabled ({reason})", { reason });
    return false;
  }

  postalservice.functions = {
    ...postalservice.functions,
    ...friendsCodeFunctions,
    /** Each iroh link connection and its network path (direct or relay), for peer probes. */
    IROH_CONNECTIONS: () => activeIroh?.connections() ?? null,
    SETNETWORKING: async (
      payload: { enabled?: boolean } | null,
    ): Promise<{ enabled: boolean }> => {
      const enabled = payload?.enabled === true
        ? await enableStageforgeNetworking()
        : await disableStageforgeNetworking("setting");
      return { enabled };
    },
    SET_LOG_LEVEL: (
      payload: { category?: string | string[]; level?: string; reset?: boolean } | null,
    ) => {
      if (payload?.reset) return resetLogLevels();
      if (!payload?.level) throw new Error("Missing level");
      return setLogLevel(payload.category ?? "", payload.level);
    },
    GET_LOG_CONFIG: () => getLogConfig(),
  };

  if (stageforgeNetworkingEnabled) {
    await enableStageforgeNetworking();
  } else {
    log.info(
      "Stageforge networking disabled. Enable it in Settings (Multiplayer) or with --stageforge-networking.",
    );
  }

  const mainAddress = await postalservice.add("./main.ts", import.meta.url);
  postalservice.setRootActor(mainAddress, "MAIN", null);

  postalservice.PostMessage({
    target: mainAddress,
    type: "MAIN",
    payload: null,
  });

  if (isWatchEnabled()) await enableHotReload(postalservice);
  const androidApk = Deno.env.get("PETPLAY_ANDROID_APK");
  if (androidApk) {
    const { startAndroidUpdates } = await import("../classes/androidUpdate.ts");
    startAndroidUpdates(Deno.cwd(), androidApk);
  } else if (Deno.build.standalone) {
    const { startUpdateWatcher } = await import("../classes/updateWatcher.ts");
    startUpdateWatcher({
      toast: (toast) => {
        const webxr = findWebxr(postalservice);
        if (webxr == null) return;
        postalservice.PostMessage({
          target: webxr,
          type: "TOAST",
          payload: { source: "Updater", tone: "info", timeoutMs: 12000, ...toast },
        });
      },
      hud: (message) => void showOnHud(postalservice, message),
    });
  }

  if (options.interactive) {
    while (true) {
      // A launch without a terminal has stdin at its end: stop reading rather than
      // post an empty line to main every 10 ms for the life of the process.
      const msgD = await asyncPrompt();
      if (msgD == null) break;
      const msg = msgD.replace(/\r/g, "");
      const currentMainAddress = postalservice.getRootActorId() ?? mainAddress;
      postalservice.PostMessage({
        target: currentMainAddress,
        type: "STDIN",
        payload: msg,
      });
      await wait(10);
    }
  }
}

function findWebxr(postalservice: PostalService) {
  return [...postalservice.localActors()].find(([, actor]) =>
    actor.workerUrl?.endsWith("/petplay/webxr.ts")
  )?.[0];
}

/** `showHudMessage` (classes/toaster.ts) for this process, which is not an actor. */
function showOnHud(postalservice: PostalService, message: HudMessage): Promise<boolean> {
  return sendToToaster(postalservice, { op: "show", message });
}

async function sendToToaster(
  postalservice: PostalService,
  data: ToasterChannelData,
): Promise<boolean> {
  const webxr = findWebxr(postalservice);
  if (webxr == null) return false;
  try {
    return await Promise.race([
      postalservice.PostMessage({
        target: webxr,
        type: "MODMESSAGE",
        payload: { channel: TOASTER_CHANNEL, data },
      }, true),
      wait(HUD_ANSWER_MS),
    ]) === true;
  } catch {
    return false;
  }
}

/** Dev loop (`--watch-webxr`): hot reload every actor, see {@link enableHotReload}. */
function isWatchEnabled(): boolean {
  const raw = Deno.args.findLast((a) => a === "--watch-webxr" || a.startsWith("--watch-webxr="));
  if (raw == null) return false;
  const value = raw.split("=", 2)[1]?.trim().toLowerCase();
  return !(value === "0" || value === "false" || value === "off" || value === "no");
}

/**
 * Patches saved code into the running actors and this process (stageforge `HotReload`): module
 * state, sockets and OpenVR handles survive. Changes a patch cannot carry (imports, exports,
 * top-level code, `__INIT__`) reload the actor instead when it defines `__SNAPSHOT__` (`webxr`
 * does), or have the actor replaced by its owner when it defines `__HOTREPLACE__` (the renderers),
 * and are logged as needing a restart otherwise. Nothing applies unless `deno task check`
 * passes. Each outcome also shows as a notice on the HUD; needing a restart, as one that stays.
 */
async function enableHotReload(postalservice: PostalService): Promise<void> {
  const restart = new RestartNeeded();
  let reminding: ReturnType<typeof setInterval> | null = null;
  const remind = (sound: boolean) => {
    const message = restart.notice((id) => postalservice.localActors().has(id as ActorId));
    if (message) {
      void showOnHud(postalservice, sound ? message : { ...message, sound: false });
      // Again and again: a reload of the scene or of Toaster clears the HUD.
      reminding ??= setInterval(() => remind(false), RESTART_REMINDER_MS);
      return;
    }
    if (reminding == null) return;
    clearInterval(reminding);
    reminding = null;
    void sendToToaster(postalservice, { op: "hide", id: RESTART_NOTICE_ID });
  };
  const notice = (line: string) => {
    if (line.startsWith("[hot] watching")) return;
    if (restart.add(line)) return remind(true);
    const content = line.replace(/^\[hot\] /, "").split("\n")[0]!;
    const ok = /: (patched|reloaded|replaced) /.test(content);
    void showOnHud(postalservice, hotReloadNotice(ok, content));
  };
  const hotLog = getPetplayLogger(["host", "hotReload"]);
  try {
    await postalservice.enableHotReload({
      check: [Deno.execPath(), "task", "check"],
      log: (line) => {
        hotLog.info("{line}", { line });
        notice(line);
      },
    });
  } catch (error) {
    hotLog.warning("hot reload unavailable: {error}", { error });
  }
}
