/**
 * The background updater of a release build: a few minutes after start and every 15 minutes, asks
 * the update channel (Settings → Install) for its newest build. A newer build of the channel this
 * build follows is installed right away with the one installer (classes/installerClient.ts, the
 * same `--update` Settings → Install → Updates runs), which keeps the previous build for
 * rollback. PetPlay then restarts into it after a toast's warning, the way Settings → Install →
 * RESTART does (classes/restart.ts: same SteamVR launch, same log).
 * A build that is only a "switch" (another channel, an older stable) is offered by toast, never
 * installed by itself.
 *
 * Runs in the server process, which reads settings from disk each time (the scene worker owns
 * and writes them). Checking is off with `updateAutoCheck: false`; installing with
 * `updateAutoInstall: false` (then it only toasts). Off in source checkouts.
 */
import { getSettingsPath, parseSettings } from "./settings.ts";
import { checkForUpdate, effectiveChannel } from "./updater.ts";
import { requestProcessRestart } from "./processExitRequest.ts";
import { canRestart } from "./restart.ts";
import type { ToastInput } from "./environment/toastStore.ts";
import type { HudMessage } from "./hudMessageTypes.ts";
import { installNotices, UPDATE_NOTICE_ID } from "./updateNotices.ts";

const FIRST_CHECK_MS = 3 * 60 * 1000;
/** One GitHub API request per check; unauthenticated GitHub allows 60 an hour per IP. */
const INTERVAL_MS = 15 * 60 * 1000;
/** How long the "restarting" toast shows before an automatic update restarts PetPlay. */
const RESTART_WARNING_MS = 10_000;

/** How the watcher reaches the headset. */
export type UpdateTeller = {
  toast: (toast: ToastInput) => void;
  /** Only for the HUD Messages mod; nothing while it is off. */
  hud: (message: HudMessage) => void;
};

export function startUpdateWatcher({ toast, hud }: UpdateTeller): () => void {
  if (!Deno.build.standalone) return () => {};
  /** Builds already toasted or installed: each is handled once per run. */
  const handled = new Set<string>();
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await check();
    } finally {
      running = false;
    }
  };
  const check = async () => {
    let settings;
    try {
      settings = parseSettings(await Deno.readTextFile(getSettingsPath())).settings;
    } catch {
      settings = parseSettings("{}").settings;
    }
    if (!settings.updateAutoCheck) return;
    let result;
    try {
      result = await checkForUpdate({ channel: effectiveChannel(settings.updateChannel) });
    } catch (error) {
      console.warn(`[updater] background check failed: ${message(error)}`);
      return;
    }
    const candidate = result.candidate;
    // A channel the user picked on purpose offers its build even when it is a "switch".
    const wanted = result.status === "update" ||
      (result.status === "switch" && settings.updateChannel != null);
    if (!candidate || !wanted || handled.has(candidate.tag)) return;
    handled.add(candidate.tag);
    console.log(`[updater] ${candidate.version} is available on ${result.channel}`);
    if (settings.updateAutoInstall && result.status === "update" && result.canApply) {
      try {
        const { runInstaller } = await import("./installerClient.ts");
        const notice = installNotices(`Installing PetPlay ${candidate.version}`, hud);
        const installed = await runInstaller(
          { command: "update", channel: result.channel },
          notice.step,
        );
        notice.done();
        if (installed == null) return;
        const version = installed.installed?.version ?? candidate.version;
        console.log(`[updater] installed ${version}: ${installed.notes.join("; ")}`);
        if (!installed.restartNeeded) return;
        if (!canRestart()) {
          toast({
            title: `PetPlay ${version} installed`,
            content: "Will take effect next time PetPlay starts",
            hud: { id: UPDATE_NOTICE_ID, icon: "✅", seconds: 10 },
          });
          return;
        }
        toast({
          title: `PetPlay ${version} installed`,
          content: `Restarting in ${RESTART_WARNING_MS / 1000} seconds...`,
          hud: { id: UPDATE_NOTICE_ID, icon: "✅", seconds: RESTART_WARNING_MS / 1000 },
        });
        setTimeout(
          () => requestProcessRestart(`automatic update to ${version}`),
          RESTART_WARNING_MS,
        );
        return;
      } catch (error) {
        console.warn(
          `[updater] automatic install of ${candidate.version} failed: ${message(error)}`,
        );
        toast({
          title: `PetPlay ${candidate.version} available`,
          content: `Automatic install failed: ${message(error)}. Settings → Install → Updates`,
          tone: "warning",
          hud: { id: UPDATE_NOTICE_ID, seconds: 12 },
        });
        return;
      }
    }
    toast({
      title: `PetPlay ${candidate.version} available`,
      content: "Open Settings → Install to update",
      hud: { id: UPDATE_NOTICE_ID, icon: "🎁", seconds: 12 },
    });
  };
  let interval: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    void run();
    interval = setInterval(() => void run(), INTERVAL_MS);
  }, FIRST_CHECK_MS);
  return () => {
    clearTimeout(first);
    if (interval != null) clearInterval(interval);
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
