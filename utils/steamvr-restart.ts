#!/usr/bin/env -S deno run -A
/**
 * Restarts SteamVR on Linux: stops it, waits until it (and Steam's launch of it) has fully exited,
 * then starts it again through Steam. SteamVR then starts PetPlay itself, as its registered overlay
 * app (`deno task steamvr:register`).
 *
 * ```sh
 * deno task steamvr:restart            # stop, wait, start, wait until PetPlay is back
 * deno task steamvr:restart -- --stop  # only stop
 * deno task steamvr:restart -- --start # only start
 * ```
 *
 * Starting again before the old launch has exited does not start SteamVR (Steam still sees the
 * app running), so every step waits, with a bound, and says what it is waiting for. Nothing is
 * killed with SIGKILL: a process that does not exit after SIGTERM is reported and the restart
 * stops there. Games using VR (VRChat) lose SteamVR too and need restarting themselves.
 *
 * The new SteamVR is started by the Steam client, not by this script, so it outlives the shell or
 * agent session that ran this.
 */

const STEAMVR_APP_ID = 250820;
/** SteamVR's own processes, by exact process name. */
const STEAMVR_PROCESSES = ["vrmonitor", "vrserver", "vrcompositor", "vrstartup"];
/** Steam's reaper for the SteamVR launch: it exits last, and blocks a relaunch until it does. */
const STEAM_LAUNCH_PATTERN = `SteamLaunch AppId=${STEAMVR_APP_ID} `;
/** PetPlay's server, as SteamVR's launcher starts it. */
const PETPLAY_PATTERN = "petplay/petplay.ts dev";

const STOP_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 45_000;
const PETPLAY_TIMEOUT_MS = 90_000;

async function pgrep(args: string[]): Promise<number[]> {
  const { stdout } = await new Deno.Command("pgrep", { args, stdout: "piped", stderr: "null" })
    .output();
  return new TextDecoder().decode(stdout).split("\n").map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== Deno.pid);
}

async function steamVrPids(): Promise<number[]> {
  const pids: number[] = [];
  for (const name of STEAMVR_PROCESSES) pids.push(...await pgrep(["-x", name]));
  return pids;
}

/** Polls `check` until it is true or `timeoutMs` passes; prints `what` while waiting. */
async function waitFor(
  what: string,
  check: () => Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  const started = performance.now();
  let reported = false;
  while (performance.now() - started < timeoutMs) {
    if (await check()) {
      if (reported) console.log(`  done after ${((performance.now() - started) / 1000).toFixed(1)}s`);
      return true;
    }
    if (!reported) {
      console.log(`waiting for ${what} (up to ${timeoutMs / 1000}s)...`);
      reported = true;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  console.error(`timed out waiting for ${what}`);
  return false;
}

async function stop(): Promise<boolean> {
  const pids = await steamVrPids();
  if (pids.length === 0 && (await pgrep(["-f", STEAM_LAUNCH_PATTERN])).length === 0) {
    console.log("SteamVR is not running");
    return true;
  }
  if (pids.length > 0) {
    console.log(`stopping SteamVR (SIGTERM to ${pids.join(", ")})`);
    for (const pid of pids) {
      try {
        Deno.kill(pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
  }
  if (
    !await waitFor("SteamVR's processes to exit", async () =>
      (await steamVrPids()).length === 0, STOP_TIMEOUT_MS)
  ) {
    console.error(`still running: ${(await steamVrPids()).join(", ")}; not killing them`);
    return false;
  }
  if (
    !await waitFor("Steam's SteamVR launch to end", async () =>
      (await pgrep(["-f", STEAM_LAUNCH_PATTERN])).length === 0, STOP_TIMEOUT_MS)
  ) return false;
  await waitFor("PetPlay to exit", async () =>
    (await pgrep(["-f", PETPLAY_PATTERN])).length === 0, STOP_TIMEOUT_MS);
  return true;
}

async function start(): Promise<boolean> {
  console.log(`starting SteamVR (steam steam://rungameid/${STEAMVR_APP_ID})`);
  // `steam` hands the URL to the running Steam client and exits: SteamVR becomes Steam's child.
  new Deno.Command("steam", {
    args: [`steam://rungameid/${STEAMVR_APP_ID}`],
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn().unref();
  if (
    !await waitFor("vrserver and vrcompositor", async () =>
      (await pgrep(["-x", "vrserver"])).length > 0 &&
      (await pgrep(["-x", "vrcompositor"])).length > 0, START_TIMEOUT_MS)
  ) return false;
  const petplay = await waitFor("SteamVR to start PetPlay", async () =>
    (await pgrep(["-f", PETPLAY_PATTERN])).length > 0, PETPLAY_TIMEOUT_MS);
  if (!petplay) {
    console.error(
      "PetPlay did not start; check it is registered and set to auto-launch (deno task steamvr:status)",
    );
  }
  return petplay;
}

if (import.meta.main) {
  if (Deno.build.os !== "linux") {
    console.error("steamvr:restart supports Linux only");
    Deno.exit(2);
  }
  const onlyStop = Deno.args.includes("--stop");
  const onlyStart = Deno.args.includes("--start");
  let ok = true;
  if (!onlyStart) ok = await stop();
  if (ok && !onlyStop) ok = await start();
  if (ok) console.log(onlyStop ? "SteamVR stopped" : "SteamVR is up");
  Deno.exit(ok ? 0 : 1);
}
