/**
 * The installer on the command line: `petplay --install`, `--uninstall`, `--update`,
 * `--update-rollback`, `--update-check`, `--update-channels`. Every change goes through the one
 * backend, classes/installer.ts; this is also the process the Settings overlay runs for them
 * (classes/installerClient.ts), so its ~500 MB of hashing never runs in a scene worker.
 *
 * With `--json` every line on stdout is one JSON object: `{"event":"progress",…}` while working,
 * then `{"event":"done",…}` (`result` is an `InstallerResult` for the changing commands) or
 * `{"event":"error","message":…}`.
 *
 * Branch builds that did not pass the base tests (classes/branchBuild.ts) are not listed or
 * installed; `--allow-untested` does, for developers.
 */
import { describeBuild } from "./buildInfo.ts";
import { getSetting } from "./settings.ts";
import {
  install,
  type InstallerProgress,
  type InstallerResult,
  installFile,
  rollback,
  uninstall,
  update,
} from "./installer.ts";
import {
  type BuildCandidate,
  checkForUpdate,
  effectiveChannel,
  isChannelId,
  listChannels,
} from "./updater.ts";

export async function runInstallerCli(args: readonly string[]): Promise<number> {
  const json = args.includes("--json");
  const emit = (event: Record<string, unknown>) => {
    if (json) console.log(JSON.stringify(event));
  };
  const say = (line: string) => {
    if (!json) console.log(line);
  };
  let lastLine = 0;
  const onProgress = (progress: InstallerProgress) => {
    emit({ event: "progress", ...progress });
    const now = Date.now();
    if (!json && (now - lastLine > 1000 || progress.phase !== "downloading")) {
      lastLine = now;
      console.log(describeProgress(progress));
    }
  };
  const finish = (result: InstallerResult, extra: Record<string, unknown> = {}) => {
    emit({ event: "done", ...extra, result });
    for (const note of result.notes) say(note);
    if (result.restartNeeded) say("Restart PetPlay to run it.");
    return 0;
  };
  try {
    if (args.includes("--install")) return finish(await install({ onProgress }));
    if (args.includes("--uninstall")) return finish(await uninstall({ onProgress }));
    const file = args.find((a) => a.startsWith("--install-file="))?.slice("--install-file=".length);
    if (file) {
      const expectedSha256 = args.find((a) => a.startsWith("--sha256="))?.slice("--sha256=".length);
      return finish(await installFile(file, { onProgress, expectedSha256 }));
    }

    const channelArg = args.find((a) => a.startsWith("--channel="))?.slice("--channel=".length);
    if (channelArg != null && !isChannelId(channelArg)) {
      throw new Error(`Not a channel: ${channelArg} (use stable or owner/repo#branch)`);
    }
    const channel = channelArg ?? effectiveChannel(readChannelSetting());

    const allowUntested = args.includes("--allow-untested");

    if (args.includes("--update-channels")) {
      const listing = await listChannels({ extraRepos: readExtraRepos() });
      const channels = listing.channels.filter((c) => c.tested || allowUntested);
      emit({ event: "done", channels, warnings: listing.warnings });
      for (const candidate of channels) say(describeCandidate(candidate));
      for (const candidate of listing.channels.filter((c) => !channels.includes(c))) {
        say(`${candidate.channel}: hidden, no build has passed the basic tests`);
      }
      for (const warning of listing.warnings) say(`(could not read ${warning})`);
      return 0;
    }

    if (args.includes("--update-rollback")) return finish(await rollback({ onProgress }));

    const check = await checkForUpdate({ channel, allowUntested });
    if (args.includes("--update-check")) {
      emit({ event: "done", check });
      say(`This is ${describeBuild()}.`);
      say(
        check.candidate
          ? `${describeCandidate(check.candidate)} (${check.status})`
          : `${channel}: ${check.reason ?? "no build for this platform"}`,
      );
      return 0;
    }

    // --update
    if (!check.canApply || !check.candidate) {
      throw new Error(`Cannot update: ${check.reason ?? "nothing to install"}`);
    }
    if (check.status === "up-to-date" && !args.includes("--force")) {
      emit({ event: "done", check, result: null });
      say(`Already on ${check.candidate.version} (${channel}).`);
      return 0;
    }
    if (!json && !args.includes("--yes")) {
      const { ask } = await import("./cli.ts");
      const verb = check.status === "switch" ? "Switch to" : "Update to";
      if (!await ask(`${verb} ${describeCandidate(check.candidate)}? [Y/n] `, true)) return 1;
    }
    return finish(await update(check.candidate, { onProgress }), { check });
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    emit({ event: "error", message: text });
    if (!json) console.error(text);
    return 1;
  }
}

function readChannelSetting(): string | null {
  try {
    return getSetting("updateChannel");
  } catch {
    return null;
  }
}

function readExtraRepos(): string[] {
  try {
    return getSetting("updateRepos");
  } catch {
    return [];
  }
}

export function describeCandidate(candidate: BuildCandidate): string {
  const when = candidate.publishedAt?.slice(0, 16).replace("T", " ") ?? "";
  const commit = candidate.commit ? ` ${candidate.commit.slice(0, 7)}` : "";
  const untested = candidate.tested ? "" : " (not tested)";
  return `${candidate.channel}: ${candidate.version}${commit} ${when}`.trim() + untested;
}

export function describeProgress(progress: InstallerProgress): string {
  switch (progress.phase) {
    case "preparing":
      return "Preparing…";
    case "indexing":
      return "Checking existing files…";
    case "downloading": {
      const of = progress.totalBytes ? ` of ${mb(progress.totalBytes)}` : "";
      const pct = progress.totalBytes
        ? ` ${Math.min(100, Math.floor((progress.receivedBytes / progress.totalBytes) * 100))}%`
        : "";
      const reused = progress.reusedBytes ? `, ${mb(progress.reusedBytes)} reused` : "";
      return `Downloading ${mb(progress.receivedBytes)}${of}${pct}${reused}`;
    }
    case "verifying":
      return "Verifying download…";
    case "testing":
      return "Testing new version…";
    case "copying":
      return "Copying PetPlay…";
    case "installing":
      return "Installing…";
    case "registering":
      return "Registering with SteamVR…";
    case "removing":
      return "Removing PetPlay…";
  }
}

function mb(bytes: number): string {
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
}
