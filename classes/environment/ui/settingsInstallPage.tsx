/**
 * Settings → Install: version and rollback, updates, the update channel, installing (a copy in
 * the install folder, registered to start with SteamVR), picking the captured screens again
 * (Linux), and logs.
 *
 * Install, uninstall, update, rollback, update checks and the channel listing are all one kind
 * of thing here, a job (`runJob`), and only one runs at a time. The job lives in this module, not
 * in the page, so its guard is synchronous and holds across re-renders and across closing and
 * reopening the window: while a job runs, every button that would start another is disabled and
 * a stale click handler still cannot start one. The Updates row shows one button for where the
 * update stands: CHECK, then UPDATE, then (greyed) UPDATING, then RESTART.
 *
 * The Update Channel row opens a picker over the page (`updateChannelPicker.tsx`). Opening it lists
 * the channels again, so a new branch build shows without a restart.
 */
import React, { useEffect, useState, useSyncExternalStore } from "react";
import { Container } from "../../../submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { getSetting, setSetting, useSetting } from "../../settings.ts";
import { describeBuild, getBuildInfo } from "../../buildInfo.ts";
import { installState } from "../../install.ts";
import { hasPreviousBuild, installerTarget } from "../../installer.ts";
import { type InstallerCommand, runInstaller } from "../../installerClient.ts";
import { logsDir } from "../../appPaths.ts";
import { copyTextToClipboard } from "../../clipboard.ts";
import {
  buildLogReportBundle,
  clearPendingCrash,
  type PendingCrashRecord,
  readPendingCrash,
  uploadLogReport,
} from "../../logReport.ts";
import {
  type BuildCandidate,
  buildChannel,
  checkForUpdate,
  effectiveChannel,
  listChannels,
  releaseRepo,
  STABLE_CHANNEL,
  type UpdateCheckResult,
} from "../../updater.ts";
import { describeProgress } from "../../installerCli.ts";
import { requestProcessExit, requestProcessRestart } from "../../processExitRequest.ts";
import { canRestart } from "../../restart.ts";
import { showHudMessage } from "../../toaster.ts";
import { installNotices, UPDATE_NOTICE_ID } from "../../updateNotices.ts";
import { pushToast } from "../toastStore.ts";
import { PostMan } from "../../../submodules/stageforge/mod.ts";
import type { CaptureResetResult } from "../../../rdp/desktopSource.ts";
import { useSettingsWindowOpen } from "../settingsWindowStore.ts";
import { Cell, Grid } from "./grid.tsx";
import { Icon } from "./icons.tsx";
import {
  Buttons,
  CellText,
  SettingCell,
  SettingsPage,
  ToggleSetting,
} from "./settingsControls.tsx";
import { COLOR } from "./tokens.ts";
import { UpdateChannelPicker } from "./updateChannelPicker.tsx";
import { buildDetails, channelName, channelRepo, mergeListing } from "./updateChannels.ts";

type JobKind = "check" | "update" | "rollback" | "install" | "uninstall" | "channels" | "share";

type InstallUi = {
  /** The running job and its latest progress line. */
  job: { kind: JobKind; text: string } | null;
  updateCheck: UpdateCheckResult | null;
  /** The last word on updates, channels and rollback. */
  updateMessage: string | null;
  /** The last word on SteamVR registration. */
  registrationMessage: string | null;
  /** The last word on logs. */
  logsMessage: string | null;
  /** An update or rollback installed a build this process is not running yet. */
  restartReady: boolean;
  channels: BuildCandidate[] | null;
  /** Why the last listing is incomplete. */
  channelsError: string | null;
  pendingCrash: PendingCrashRecord | null;
  copiedLogs: boolean;
};

let ui: InstallUi = {
  job: null,
  updateCheck: null,
  updateMessage: null,
  registrationMessage: null,
  logsMessage: null,
  restartReady: false,
  channels: null,
  channelsError: null,
  pendingCrash: readPendingCrash(),
  copiedLogs: false,
};
const listeners = new Set<() => void>();

function update(patch: Partial<InstallUi>) {
  ui = { ...ui, ...patch };
  for (const listener of listeners) listener();
}

function useInstallUi(): InstallUi {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => ui,
    () => ui,
  );
}

/** Runs `work` as the one job, unless a job is already running. */
async function runJob(
  kind: JobKind,
  text: string,
  work: (progress: (text: string) => void) => Promise<void>,
): Promise<void> {
  if (ui.job != null) return;
  update({ job: { kind, text } });
  try {
    await work((progress) => update({ job: { kind, text: progress } }));
  } finally {
    update({ job: null });
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Install, uninstall, update and rollback all run the one installer (classes/installer.ts). */
function runInstallerJob(
  kind: "update" | "rollback" | "install" | "uninstall",
  request: InstallerCommand,
  label: string,
) {
  const registration = kind === "install" || kind === "uninstall";
  const report = (text: string) =>
    update(registration ? { registrationMessage: text } : { updateMessage: text });
  const source = registration ? "Install" : "Updater";
  void runJob(kind, `${label}…`, async (progress) => {
    const notice = installNotices(label, (message) => void showHudMessage(message));
    try {
      const result = await runInstaller(request, (step) => {
        progress(describeProgress(step));
        notice.step(step);
      });
      notice.done();
      const summary = result == null
        ? "Already up to date"
        : result.restartNeeded
        ? `${result.notes[0] ?? "Done"}. ${
          canRestart() ? "Restart to run it" : "Restart PetPlay to run it"
        }.`
        : result.notes.at(-1) ?? "Done";
      update({
        updateCheck: null,
        restartReady: ui.restartReady || Boolean(result?.restartNeeded),
      });
      report(summary);
      pushToast({
        source,
        title: summary,
        tone: "info",
        timeoutMs: 10000,
        hud: { id: UPDATE_NOTICE_ID, icon: "✅", seconds: 10 },
      });
    } catch (error) {
      report(errorText(error));
      pushToast({
        source,
        title: errorText(error),
        tone: "warning",
        hud: { id: UPDATE_NOTICE_ID, seconds: 10 },
      });
    }
  });
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function checkUpdates(channel: string) {
  void runJob("check", `Checking ${channel}…`, async () => {
    try {
      const result = await checkForUpdate({ channel });
      const summary = result.candidate == null
        ? capitalized(result.reason ?? `no ${channel} build for this OS`)
        : result.status === "up-to-date"
        ? `Up to date (${result.candidate.version})`
        : `${result.candidate.version} available${result.canApply ? "" : ` (${result.reason})`}`;
      update({ updateCheck: result, updateMessage: summary });
    } catch (error) {
      update({ updateMessage: errorText(error) });
      pushToast({ source: "Updater", title: errorText(error), tone: "warning", hud: {} });
    }
  });
}

/** A listing takes several of the 60 requests an hour GitHub allows, so a newer one is kept. */
const LISTING_FRESH_MS = 60_000;
let listedAt = -Infinity;

function refreshChannels() {
  void runJob("channels", "Listing channels…", async () => {
    try {
      const listing = await listChannels({ extraRepos: getSetting("updateRepos") });
      // A warning is "owner/repo: reason (what a developer can do)"; there is room for the reason.
      const channelsError = listing.warnings[0]?.replace(/^[^:]*: | \([^)]*\)$/g, "") ?? null;
      if (channelsError == null) listedAt = performance.now();
      update({ channels: mergeListing(ui.channels ?? [], listing), channelsError });
    } catch (error) {
      update({ channelsError: errorText(error) });
    }
  });
}

/** Follows `channel`. Not a job: it installs nothing, and a running listing does not mind it. */
function selectChannel(channel: string) {
  if (ui.job != null && ui.job.kind !== "channels") return;
  // Following the build's own channel again stores nothing, so a later branch build keeps its own.
  setSetting(
    "updateChannel",
    channel === (buildChannel(getBuildInfo()) ?? STABLE_CHANNEL) ? null : channel,
  );
  const candidate = ui.channels?.find((c) => c.channel === channel);
  update({
    updateCheck: null,
    updateMessage: candidate ? `${channelName(channel)}: ${buildDetails(candidate)}` : null,
  });
}

const LOGS_NOTICE_ID = "send-logs";

function shareLogs() {
  void runJob("share", "Uploading redacted logs…", async () => {
    const crash = ui.pendingCrash;
    try {
      const bundle = await buildLogReportBundle({
        trigger: crash ? "crash-prompt" : "ui",
        includeLiveHealth: true,
        includePrevious: true,
        ...(crash
          ? {
            crash: {
              occurredAt: crash.occurredAt,
              exitCode: crash.exitCode,
              signal: crash.signal,
              frameCpuGuard: crash.frameCpuGuard,
              summary: crash.summary,
              logFile: crash.logPath.split(/[/\\]/).pop(),
            },
          }
          : {}),
      });
      if (bundle.files.length === 0) {
        update({ logsMessage: "No log files to share" });
        return;
      }
      void showHudMessage({ id: LOGS_NOTICE_ID, icon: "📤", text: "Sending logs", progress: null });
      const result = await uploadLogReport(bundle);
      if (crash) {
        clearPendingCrash();
        update({ pendingCrash: null });
      }
      const copied = await copyTextToClipboard(result.id);
      update({ logsMessage: copied ? `Sent as ${result.id} (ID copied)` : `Sent as ${result.id}` });
      pushToast({
        source: "Logs",
        title: `Logs shared: ${result.id}`,
        content: copied ? "Report ID copied to clipboard" : "Share this ID in your bug report",
        tone: "info",
        hud: { id: LOGS_NOTICE_ID, icon: "✅", seconds: 12 },
      });
    } catch (error) {
      update({ logsMessage: `Upload failed: ${errorText(error)}` });
      pushToast({
        source: "Logs",
        title: "Log upload failed",
        content: errorText(error),
        tone: "error",
        hud: { id: LOGS_NOTICE_ID, seconds: 10 },
      });
    }
  });
}

async function copyLogsPath() {
  if (await copyTextToClipboard(logsDir())) {
    update({ copiedLogs: true });
    setTimeout(() => update({ copiedLogs: false }), 2000);
  } else {
    pushToast({ source: "Logs", title: "Clipboard copy unavailable", tone: "warning", hud: {} });
  }
}

const CAPTURE_RESET_TEXT: Record<CaptureResetResult, string> = {
  "asking": "Pick the screens again in the window on your desktop",
  "already-asking": "The screen picker is already open on your desktop",
  "next-time": "PetPlay asks again the next time it captures the desktop",
};

/** Forgets the screens picked in the desktop's sharing dialog, which opens again. */
async function resetCapture() {
  try {
    const source = await PostMan.find("desktopSource");
    if (!source) throw new Error("Desktop capture is not running");
    const result = await PostMan.PostMessage({
      target: source,
      type: "RESETCAPTURE",
      payload: null,
    }, true) as CaptureResetResult;
    pushToast({
      source: "Capture",
      title: "Screen choice reset",
      content: CAPTURE_RESET_TEXT[result],
      tone: "info",
      hud: { icon: "🖥️", seconds: 10 },
    });
  } catch (error) {
    pushToast({
      source: "Capture",
      title: "Could not reset the screen choice",
      content: errorText(error),
      tone: "warning",
      hud: {},
    });
  }
}

/** "11 Dec": the crash may be of a run long ago. */
function crashDay(crash: PendingCrashRecord): string {
  return new Date(crash.occurredAt)
    .toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** The channel followed, and that pressing the row (the whole tile) opens a list. */
function ChannelValue({ channel, disabled }: { channel: string; disabled: boolean }) {
  const ink = disabled ? COLOR.inkDim : COLOR.ink;
  return (
    <Grid cols={1} rows={1} padding={0}>
      <Cell col={0} row={0} surface="well">
        <Grid cols={6} rows={1} padding={4} gap={4}>
          <Cell col={0} row={0} colSpan={5} alignItems="flex-start" paddingX={12}>
            <CellText color={ink} inset={12}>{channelName(channel)}</CellText>
          </Cell>
          <Cell col={5} row={0}>
            <Icon name="arrow_forward" size={22} color={ink} />
          </Cell>
        </Grid>
      </Cell>
    </Grid>
  );
}

export function InstallPage({ showGuides, active }: { showGuides: boolean; active: boolean }) {
  const state = useInstallUi();
  const real = installState();
  const build = getBuildInfo();
  const channelSetting = useSetting("updateChannel");
  const channel = effectiveChannel(channelSetting, build);
  const job = state.job;
  const busy = job != null;
  const listing = job?.kind === "channels";
  const [picking, setPicking] = useState(false);
  const windowOpen = useSettingsWindowOpen();
  useEffect(() => {
    if (!active || !windowOpen) setPicking(false);
  }, [active, windowOpen]);
  const openPicker = () => {
    setPicking(true);
    if (performance.now() - listedAt > LISTING_FRESH_MS) refreshChannels();
  };
  const updating = job?.kind === "update" || job?.kind === "rollback";
  const canRollBack = real.canInstall && hasPreviousBuild(installerTarget());

  const check = state.updateCheck;
  const available = check?.candidate != null && check.canApply && check.status !== "up-to-date";
  const primary = state.restartReady
    ? canRestart()
      ? {
        label: "RESTART",
        tone: "accent" as const,
        onClick: () => {
          update({ updateMessage: "Restarting PetPlay…" });
          requestProcessRestart("update installed");
        },
      }
      : null
    : updating
    ? { label: "UPDATING", disabled: true, onClick: () => {} }
    : job?.kind === "check"
    ? { label: "CHECKING", disabled: true, onClick: () => {} }
    : available
    ? {
      label: check.status === "switch" ? "SWITCH" : "UPDATE",
      tone: "accent" as const,
      disabled: busy,
      onClick: () =>
        runInstallerJob(
          "update",
          { command: "update", channel: check.channel },
          `Installing ${check.candidate!.version}`,
        ),
    }
    : { label: "CHECK", disabled: busy, onClick: () => checkUpdates(channel) };
  const updatesHint = updating || job?.kind === "check" || job?.kind === "channels"
    ? job!.text
    : state.updateMessage ??
      (state.restartReady && !canRestart() ? "Restart PetPlay to run the new build" : null) ??
      `Check for updates on ${channelName(channel)}`;

  const outdated = real.installed && !real.runningInstalled && !real.upToDate;
  const registering = job?.kind === "install" || job?.kind === "uninstall";
  const registrationHint = registering ? job!.text : state.registrationMessage ??
    (!real.canInstall
      ? "Running from source (use deno task steamvr:register)"
      : !real.installed
      ? "Install PetPlay and start it with SteamVR"
      : outdated
      ? `${real.installedBuild?.version ?? "Another version"} is currently installed`
      : `Starts with SteamVR, from ${real.installedPath}`);
  const setRegistered = (next: boolean) => {
    if (next) runInstallerJob("install", { command: "install" }, "Installing");
    else runInstallerJob("uninstall", { command: "uninstall" }, "Uninstalling");
  };

  // Linux's sharing dialog remembers the screens picked in it, so there the row is shared.
  const canResetCapture = Deno.build.os === "linux";

  const crash = state.pendingCrash;
  const sharing = job?.kind === "share";

  return (
    <>
      {/* The page stays mounted under the picker: the window's search knows its settings by that. */}
      <Container display={picking ? "none" : "flex"} width="100%" height="100%">
        <SettingsPage showGuides={showGuides}>
          <SettingCell
            row={0}
            title="Version"
            hint={describeBuild()}
            controlCols={(canRollBack ? 2 : 0) + (canRestart() ? 2 : 0) + 2}
          >
            <Buttons
              buttons={[
                canRollBack && {
                  label: "ROLL BACK",
                  disabled: busy,
                  onClick: () =>
                    runInstallerJob("rollback", { command: "rollback" }, "Rolling back"),
                },
                canRestart() && {
                  label: "RESTART",
                  disabled: busy,
                  onClick: () => {
                    update({ updateMessage: "Restarting PetPlay…" });
                    requestProcessRestart("user requested restart");
                  },
                },
                {
                  label: "QUIT",
                  tone: "danger",
                  disabled: busy,
                  onClick: () => {
                    update({ updateMessage: "Quitting PetPlay…" });
                    requestProcessExit("user requested quit");
                  },
                },
              ]}
            />
          </SettingCell>
          <SettingCell row={1} title="Updates" hint={updatesHint} controlCols={2}>
            {primary && <Buttons buttons={[primary]} />}
          </SettingCell>
          <SettingCell
            row={2}
            title="Update Channel"
            hint={channelSetting == null
              ? "Default channel for this version"
              : channel === STABLE_CHANNEL
              ? "Latest release"
              : `Test builds from ${channelRepo(channel, releaseRepo()) ?? "a development branch"}`}
            disabled={busy && !listing}
            controlCols={5}
            onClick={busy && !listing ? undefined : openPicker}
          >
            <ChannelValue channel={channel} disabled={busy && !listing} />
          </SettingCell>
          <SettingCell
            row={3}
            span={canResetCapture ? 1 : 2}
            title="Install"
            hint={registrationHint}
            disabled={!real.canInstall}
            controlCols={!outdated ? 2 : canResetCapture ? 3 : 4}
          >
            {real.canInstall && (
              <Buttons
                buttons={[
                  (!real.installed || outdated) && {
                    label: job?.kind === "install" ? "INSTALLING" : "INSTALL",
                    tone: "accent",
                    disabled: busy,
                    onClick: () => setRegistered(true),
                  },
                  real.installed && {
                    label: job?.kind === "uninstall"
                      ? "REMOVING"
                      : outdated && canResetCapture
                      ? "REMOVE"
                      : "UNINSTALL",
                    tone: "danger",
                    disabled: busy,
                    onClick: () => setRegistered(false),
                  },
                ]}
              />
            )}
          </SettingCell>
          {canResetCapture && (
            <SettingCell
              row={3}
              col={1}
              span={1}
              title="Screen Capture"
              hint="Pick screens again"
              controlCols={2}
            >
              <Buttons buttons={[{ label: "RESET", onClick: () => void resetCapture() }]} />
            </SettingCell>
          )}
          <SettingCell
            row={4}
            title={crash ? "Crash Report" : "Logs"}
            hint={sharing
              ? job.text
              : state.logsMessage ?? (crash ? `${crashDay(crash)}: ${crash.summary}` : logsDir())}
            hintTone={crash && !sharing && state.logsMessage == null ? "danger" : "dim"}
            controlCols={4}
          >
            <Buttons
              buttons={[
                {
                  label: sharing ? "SENDING" : "SHARE",
                  tone: "accent",
                  disabled: busy,
                  onClick: shareLogs,
                },
                {
                  label: state.copiedLogs ? "COPIED" : "COPY PATH",
                  onClick: () => void copyLogsPath(),
                },
              ]}
            />
          </SettingCell>
          <ToggleSetting
            row={5}
            title="Share Crashes"
            hint="Send logs after a crash"
            value={useSetting("autoShareCrashReports")}
            onChange={(next) => setSetting("autoShareCrashReports", next)}
          />
        </SettingsPage>
      </Container>
      {picking && (
        <UpdateChannelPicker
          builds={state.channels}
          current={channel}
          loading={listing}
          error={state.channelsError}
          showGuides={showGuides}
          onRefresh={refreshChannels}
          onPick={(next) => {
            selectChannel(next);
            setPicking(false);
          }}
          onClose={() => setPicking(false)}
        />
      )}
    </>
  );
}
