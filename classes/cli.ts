/**
 * Command-line actions that do their job and exit without starting PetPlay:
 *
 * - `--help`, `--version`
 * - `--logs`: where the logs are (the running or last run is `current.log`)
 * - `--reset`: settings, layouts and the screen-capture permission back to defaults
 *
 * - `--install`, `--uninstall`, `--update`, `--update-check`, `--update-channels`,
 *   `--update-rollback`: the installer (classes/installerCli.ts → classes/installer.ts)
 */
import { join } from "@std/path";
import { checkoutRoot, configDir, logsDir, tempDir } from "./appPaths.ts";
import { describeBuild, getBuildInfo, INSTALLER_PROTOCOL } from "./buildInfo.ts";

/** Runs a command-line action; `null` when the arguments ask for none (start PetPlay). */
export async function runCliCommand(args: readonly string[]): Promise<number | null> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return 0;
  }
  if (args.includes("--version")) {
    // `--json` is what the updater runs on a downloaded build to prove it starts.
    // `installer` is the --json installer protocol classes/installerClient.ts checks before it
    // runs this build for an install, update or rollback.
    console.log(
      args.includes("--json")
        ? JSON.stringify({ ...getBuildInfo(), installer: INSTALLER_PROTOCOL })
        : describeBuild(),
    );
    return 0;
  }
  if (args.includes("--logs")) {
    console.log(logsDir());
    console.log(`(this or the last run: ${join(logsDir(), "current.log")})`);
    return 0;
  }
  if (args.includes("--share-logs")) return await shareLogs(args);
  if (args.includes("--reset")) return await reset(args.includes("--yes"));
  if (args.includes("--test")) {
    const { runSelfTest } = await import("./selfTest.ts");
    return await runSelfTest(args);
  }
  if (
    args.some((a) =>
      a === "--add-mod" || a.startsWith("--add-mod=") ||
      a === "--remove-mod" || a.startsWith("--remove-mod=") ||
      a === "--list-mods"
    )
  ) {
    const { runModCli } = await import("./mods/modCli.ts");
    return await runModCli(args);
  }
  if (
    args.some((a) =>
      a === "--install" || a === "--uninstall" || a === "--update" || a.startsWith("--update-") ||
      a.startsWith("--install-file=")
    )
  ) {
    const { runInstallerCli } = await import("./installerCli.ts");
    return await runInstallerCli(args);
  }
  return null;
}

const HELP = `PetPlay: desktop, keyboard and spatial UI overlay for SteamVR and OpenXR

Run with no arguments to start PetPlay.

  --version     print the version and exit
  --test        run built-in self-test (boot, WebXR, OpenVR, renderer, capture) and exit
  --logs        print where the logs are and exit
  --share-logs [--note=TEXT] [--no-previous] [--out=PATH] [--url=URL] [--dry-run] [--json]
                package redacted logs (current + recent previous runs) and upload a diagnostic report (or save with --out)
  --reset       reset settings, layouts and the screen-capture permission, and exit
                (asks first; add --yes to skip the question)
  --update [--channel=C] [--yes]
                update to the newest build on the channel (default: the one this build
                came from; "stable", or owner/repo#branch for a branch build)
  --update-check [--channel=C]
                print whether an update is available and exit
  --update-channels
                list the channels with a build for this platform
  --update-rollback
                put back the build the last update replaced
                (all --update commands take --json for one JSON object per line)
  --install-file=PATH [--sha256=HEX]
                install that PetPlay executable (a local build) in place of this one
  --peer-node=NAME --peer-with=OTHER[,…] [--peer-instance=WORD] [--agent-repl-port=N]
                coop networking and the agent REPL only, without VR, in a synthesized
                VRChat instance, for testing coop tools against a real second machine
  --remote-desktop [--address=IP] [--port=N] [--media-port=N]
                only offer this computer's screens, sound, mouse and keyboard to your other
                devices, without VR: over Tailscale, or the local network without it
  --openxr, --steamvr
                use that VR runtime. Without either, Linux uses OpenXR (WiVRn, Monado) when a
                headset is connected through it or SteamVR is not installed, else SteamVR
  --no-terminal
                keep a Linux release in the launching process (no new terminal window)
  --frame-unsafe
                disable the Steam Frame sustained-CPU overload guard
  --install     install this PetPlay and start it with SteamVR
  --uninstall   remove the installed PetPlay and its SteamVR entry
  --add-mod PATH
                register an external mod folder (or its mod.json) without copying it
  --remove-mod ID|PATH
                unregister a mod added with --add-mod
  --list-mods   list installed and added mods and exit
  --help        this text`;

/** What `--reset` removes: everything PetPlay saved, except logs and an installed copy. */
function resetTargets(): string[] {
  const targets = [configDir()];
  // A checkout's tmp/ belongs to its dev tools too; only a release's scratch is PetPlay's alone.
  if (checkoutRoot() == null) targets.push(tempDir());
  return targets.filter(exists);
}

async function reset(confirmed: boolean): Promise<number> {
  const targets = resetTargets();
  if (targets.length === 0) {
    console.log("Nothing to reset: PetPlay has no saved settings.");
    return 0;
  }
  console.log(
    "This removes PetPlay's saved settings, window layouts and screen-capture permission:",
  );
  for (const target of targets) console.log(`  ${target}`);
  console.log(
    "Logs and an installed PetPlay are kept. Close PetPlay first, or it saves them again.",
  );
  if (!confirmed) {
    if (!Deno.stdin.isTerminal()) {
      console.log("Not reset: run with --reset --yes to confirm without a terminal.");
      return 1;
    }
    if (!await ask("Reset PetPlay? [y/N] ")) {
      console.log("Not reset.");
      return 1;
    }
  }
  for (const target of targets) Deno.removeSync(target, { recursive: true });
  console.log("PetPlay is reset to its defaults.");
  return 0;
}

function flagValue(args: readonly string[], prefix: string): string | undefined {
  const hit = args.find((a) => a.startsWith(prefix));
  return hit != null ? hit.slice(prefix.length) : undefined;
}

async function shareLogs(args: readonly string[]): Promise<number> {
  const {
    buildLogReportBundle,
    clearPendingCrash,
    getLogCollectorUrl,
    readPendingCrash,
    uploadLogReport,
    writeLogReportFile,
  } = await import("./logReport.ts");

  const asJson = args.includes("--json");
  const dryRun = args.includes("--dry-run");
  const includePrevious = !args.includes("--no-previous");
  const note = flagValue(args, "--note=");
  const outPath = flagValue(args, "--out=");
  const collectorUrl = flagValue(args, "--url=");
  const pendingCrash = readPendingCrash();

  const bundle = await buildLogReportBundle({
    trigger: "cli",
    note,
    includePrevious,
    includeLiveHealth: true,
    ...(pendingCrash
      ? {
        crash: {
          occurredAt: pendingCrash.occurredAt,
          exitCode: pendingCrash.exitCode,
          signal: pendingCrash.signal,
          frameCpuGuard: pendingCrash.frameCpuGuard,
          summary: pendingCrash.summary,
          logFile: pendingCrash.logPath.split(/[/\\]/).pop(),
        },
      }
      : {}),
  });

  if (bundle.files.length === 0) {
    const msg = `No log files found in ${logsDir()}.`;
    if (asJson) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(msg);
    return 1;
  }

  if (dryRun) {
    const summary = {
      ok: true,
      dryRun: true,
      collectorUrl: getLogCollectorUrl(collectorUrl),
      files: bundle.files.map((f) => ({
        name: f.name,
        bytes: f.content.length,
        originalBytes: f.originalBytes,
        truncated: f.truncated,
      })),
      hasLiveHealth: bundle.manifest.liveHealth !== undefined,
      hasSettings: bundle.settings !== undefined,
      crash: bundle.manifest.crash ?? null,
    };
    if (asJson) {
      console.log(JSON.stringify(summary));
    } else {
      console.log(`Dry run — would upload to ${summary.collectorUrl}:`);
      for (const f of summary.files) {
        console.log(
          `  ${f.name} (${Math.round(f.bytes / 1024)} KiB${f.truncated ? ", truncated" : ""})`,
        );
      }
      if (summary.hasLiveHealth) console.log("  + live /health/actors snapshot");
      if (summary.hasSettings) console.log("  + redacted settings.json");
    }
    return 0;
  }

  if (outPath) {
    const written = await writeLogReportFile(bundle, outPath);
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...written }));
    } else {
      console.log(
        `Saved redacted log bundle to ${written.path} (${Math.round(written.bytes / 1024)} KiB).`,
      );
    }
    return 0;
  }

  try {
    const result = await uploadLogReport(bundle, { collectorUrl });
    if (pendingCrash) clearPendingCrash();
    let copied = false;
    try {
      const { copyTextToClipboard } = await import("./clipboard.ts");
      copied = await copyTextToClipboard(result.id);
    } catch {
      // Clipboard is best-effort in CLI mode.
    }
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...result, copied }));
    } else {
      console.log(`Uploaded log report: ${result.id}`);
      console.log(
        `  Files: ${bundle.files.map((f) => f.name).join(", ")} (${
          Math.max(1, Math.round(result.bytesSent / 1024))
        } KiB gzipped)`,
      );
      console.log(`  Expires: ${result.expiresAt}`);
      if (copied) console.log("  (Report ID copied to clipboard)");
    }
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (asJson) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(`Failed to share logs: ${msg}`);
    return 1;
  }
}

/** Reads a yes/no answer from the terminal; anything but y/yes is no unless `fallback`. */
export async function ask(question: string, fallback = false): Promise<boolean> {
  await Deno.stdout.write(new TextEncoder().encode(question));
  const buffer = new Uint8Array(256);
  const read = await Deno.stdin.read(buffer);
  if (read == null) return fallback;
  const answer = new TextDecoder().decode(buffer.subarray(0, read)).trim().toLowerCase();
  if (answer === "") return fallback;
  return answer === "y" || answer === "yes";
}

function exists(path: string): boolean {
  try {
    Deno.statSync(path);
    return true;
  } catch {
    return false;
  }
}
