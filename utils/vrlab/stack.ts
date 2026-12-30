/**
 * Brings the synthetic VR stack up and down in the order that works:
 *
 * 1. the scoped lab SteamVR (`petplay-ovrdriver-lab.py`, Touch-compatible synthetic hands);
 * 2. the guarded keepalive overlay client, **as soon as vrcompositor exists**: a direct-launched
 *    vrserver exits about 17 s after start with no client, and PetPlay never starts SteamVR itself;
 * 3. a PetPlay server (scratch copies of the layout/settings, offline, silent and
 *    without the user's own mods unless told otherwise), waited on
 *    until its supervisor attaches;
 * 4. VRChat through Steam, waited on until it enters a world.
 *
 * `down` reverses it; the lab restores the SteamVR settings it changed when it exits.
 */
import { dirname, fromFileUrl, join, resolve } from "@std/path";
import { health, sceneReady, supervisorPhase } from "./petplay.ts";
import * as vrchat from "./vrchat.ts";
import { desktopEnv, pidsMatching, pidsNamed, sleep, waitFor } from "./util.ts";

const ROOT = join(dirname(fromFileUrl(import.meta.url)), "..", "..");
const LOG_DIR = join(ROOT, "logs", "vrlab");
const STATE_PATH = join(LOG_DIR, "state.json");
const LAB_RESTORE = join(ROOT, "logs", "ovrdriver-lab", "restore.json");
const CONFIG = `${Deno.env.get("HOME")}/.config/petplay`;

type StackState = { petplayPid?: number; petplayStartTicks?: string; startedAt?: string };

/** Distinguish an owned compiled/source server from a later process reusing its PID. */
export function processStartTicks(pid: number): string | null {
  try {
    const fields = Deno.readTextFileSync(`/proc/${pid}/stat`).split(") ").at(-1)!.split(" ");
    return fields[0] === "Z" ? null : fields[19] ?? null;
  } catch {
    return null;
  }
}

function readState(): StackState {
  try {
    return JSON.parse(Deno.readTextFileSync(STATE_PATH));
  } catch {
    return {};
  }
}

function writeState(state: StackState): void {
  Deno.mkdirSync(LOG_DIR, { recursive: true });
  Deno.writeTextFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

/**
 * Starts a long-lived child in its own session with output in `logs/vrlab/<log>` (or at `log`
 * when it is absolute). Output goes to the file directly, not a pipe: the children outlive this
 * process.
 */
export function spawnLogged(
  command: string,
  args: string[],
  log: string,
  env: Record<string, string> = {},
  cwd = ROOT,
): number {
  const path = resolve(LOG_DIR, log);
  Deno.mkdirSync(dirname(path), { recursive: true });
  const child = new Deno.Command("setsid", {
    args: [
      "sh",
      "-c",
      'log="$1"; shift; exec "$@" > "$log" 2>&1 < /dev/null',
      "sh",
      path,
      command,
      ...args,
    ],
    cwd,
    env: { ...desktopEnv(), ...env },
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  child.unref();
  return child.pid;
}

export function steamVrRunning(): boolean {
  return pidsNamed("vrserver").length > 0;
}

/**
 * Quits a SteamVR session that is not a lab (the user's own), as `petplay-ovrdriver-lab.py`'s
 * `stop()` does: the server side first so it can release its clients, then a compositor left
 * behind. Stop SteamVR's clients (PetPlay, VRChat) before this: vrserver waits for them.
 */
export async function quitSteamVr(log: (line: string) => void = console.log): Promise<void> {
  log("quitting SteamVR");
  for (const name of ["steamvr_room_se", "vrstartup", "vrmonitor", "vrserver"]) {
    for (const pid of pidsNamed(name)) {
      try {
        Deno.kill(pid, "SIGTERM");
      } catch { /* Already gone. */ }
    }
  }
  await waitFor("SteamVR to exit", () => !steamVrRunning(), 15_000).catch(() => {});
  if (!steamVrRunning()) {
    for (const pid of pidsNamed("vrcompositor")) {
      try {
        Deno.kill(pid, "SIGTERM");
      } catch { /* Already gone. */ }
    }
    await waitFor("vrcompositor to exit", () => pidsNamed("vrcompositor").length === 0, 5_000)
      .catch(() => {});
  }
  if (steamVrRunning() || pidsNamed("vrcompositor").length > 0) {
    throw new Error("SteamVR did not quit; close it from Steam and try again");
  }
}

/**
 * A normal SteamVR session (not a lab) is running and a lab needs its own: quit it, when `replace`
 * (`--replace-steamvr`) or after asking in a terminal. Its clients go first, since vrserver waits
 * for them: VRChat, PetPlay, and the `petplay-steamvr` unit that would start PetPlay again.
 */
export async function replaceDesktopSteamVr(
  replace: boolean,
  log: (line: string) => void = console.log,
): Promise<void> {
  const question =
    "SteamVR is running outside a lab. Quit it (with PetPlay and VRChat) and start the lab?";
  if (!replace && !(Deno.stdin.isTerminal() && confirm(question))) {
    throw new Error("SteamVR is already running outside a lab: quit it, or pass --replace-steamvr");
  }
  // PetPlay first, by its own pid: a whole-group SIGTERM (`systemctl stop`) cuts its helpers
  // off mid-shutdown. Then the unit, so its SteamVR watcher does not start it again.
  await down({
    stopPetplay: true,
    log: (line) => {
      if (line !== "SteamVR settings restored") log(line);
    },
  });
  await new Deno.Command("systemctl", { args: ["--user", "stop", "petplay-steamvr"] }).output();
  await quitSteamVr(log);
}

export function labRunning(): boolean {
  return pidsMatching("petplay-ovrdriver-lab.py", "run").length > 0;
}

/**
 * The guarded keepalive overlay client. Start it as soon as vrcompositor exists: a
 * direct-launched vrserver exits about 17 s after start with no client.
 */
export async function ensureKeepalive(
  log: (line: string) => void = console.log,
  seconds?: number,
): Promise<void> {
  if (pidsMatching("petplay-ovrdriver-lab-probe.ts").length > 0) return;
  log("connecting the keepalive client");
  spawnLogged("deno", [
    "run",
    "-A",
    "utils/petplay-ovrdriver-lab-probe.ts",
    `--hold-open=${seconds ? seconds : "forever"}`,
  ], "keepalive.log");
  await waitFor("the keepalive to hold the runtime", () => {
    try {
      return Deno.readTextFileSync(join(LOG_DIR, "keepalive.log")).includes("Holding guarded");
    } catch {
      return false;
    }
  }, 30_000);
}

/** Mods a lab leaves off: they use the microphone, or change something outside the lab. */
const LAB_DISABLED_MODS = ["voice-typing", "ambient-brightness"];

/** The user's settings without their own mods, so a lab only runs what is in the checkout. */
function isolateSettings(path: string): void {
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(Deno.readTextFileSync(path));
  } catch { /* No saved file yet. */ }
  const disabled = Array.isArray(settings.disabledMods) ? settings.disabledMods : [];
  Deno.writeTextFileSync(
    path,
    JSON.stringify(
      {
        ...settings,
        // Where the scripts look for the menu, and lasers that go where they point the hands.
        laserOffsets: {},
        wristMenuHand: "right",
        wristMenuOffset: null,
        wristMenuHideAngle: 0,
        extraModPaths: [],
        disabledMods: [...new Set([...disabled, ...LAB_DISABLED_MODS])],
        stageforgeNetworking: false,
        desktopNotifications: false,
        autoShareCrashReports: false,
        updateAutoCheck: false,
      },
      null,
      2,
    ),
  );
}

/**
 * Leaves the layout without windows: none of this machine's screens in pictures, and no laser that
 * moves its mouse. PetPlay still asks to capture the screen when it starts.
 */
function removeDisplays(path: string): void {
  try {
    const layout = JSON.parse(Deno.readTextFileSync(path));
    layout.graph = { ...layout.graph, nodes: {}, hitboxes: {} };
    Deno.writeTextFileSync(path, JSON.stringify(layout));
  } catch { /* No saved file yet. */ }
}

export type UpOptions = {
  seconds?: number;
  /** Use the real ~/.config/petplay layout and settings instead of scratch copies. */
  realConfig?: boolean;
  vrchat?: boolean;
  /** `false`: no displays from the user's layout (`--no-displays`). */
  displays?: boolean;
  /** Driver-direct backend, for `vrlab eye` (default on). */
  eyeCapture?: boolean;
  displayProfile?: "lab" | "beyond75";
  /** Exact compiled executable; omit for the source development runner. */
  executable?: string;
  /** Quit a normal SteamVR session that is running, without asking (`--replace-steamvr`). */
  replaceSteamVr?: boolean;
  log?: (line: string) => void;
};

export async function up(options: UpOptions = {}): Promise<void> {
  const log = options.log ?? console.log;
  const state = readState();
  const executable = options.executable ? resolve(options.executable) : null;
  if (executable && !(await Deno.stat(executable)).isFile) {
    throw new Error("Release executable must be a file");
  }
  if (options.displayProfile && !["lab", "beyond75"].includes(options.displayProfile)) {
    throw new Error("Unknown display profile");
  }
  if (labRunning() && options.displayProfile === "beyond75") {
    const settings = JSON.parse(
      await Deno.readTextFile(
        `${Deno.env.get("HOME")}/.local/share/Steam/config/steamvr.vrsettings`,
      ),
    );
    if (
      settings.driver_petplay?.renderWidth !== 3562 || settings.driver_petplay?.refreshHz !== 75
    ) throw new Error("Existing lab does not use beyond75; stop it before changing profiles");
  }
  if (executable && await health() != null) {
    throw new Error("PetPlay is already running; stop it before selecting a release executable");
  }
  if (!labRunning()) {
    if (steamVrRunning()) await replaceDesktopSteamVr(options.replaceSteamVr ?? false, log);
    if (restorePending()) {
      throw new Error(
        `a previous lab left ${LAB_RESTORE}: run \`python3 utils/petplay-ovrdriver-lab.py recover\``,
      );
    }
    log("starting lab SteamVR (synthetic headset, Touch-compatible hands)");
    spawnLogged("python3", [
      "utils/petplay-ovrdriver-lab.py",
      "run",
      "--direct-server",
      "--x11-compositor",
      "--guard-monitor",
      "--touch-controllers",
      // Driver-direct: the driver owns every layer's images, so `vrlab eye` can read back what
      // the synthetic headset is shown, VRChat and overlays alike.
      ...(options.eyeCapture === false ? [] : ["--driver-direct"]),
      "--display-profile",
      options.displayProfile ?? "lab",
      "--seconds",
      String(options.seconds ?? 0), // 0: until `vrlab down`
    ], "lab.log");
    await waitFor("vrcompositor", () => pidsNamed("vrcompositor").length > 0, 40_000, 200);
  }
  await ensureKeepalive(log, options.seconds);
  if (await health() == null) {
    // As SteamVR starts it. Without a key of its own it is `system.generated.deno`, as the keepalive
    // is, and SteamVR gives the controllers to only one of the two.
    const env: Record<string, string> = { STEAMVR_APPKEY: "petplay.overlay" };
    if (!options.realConfig) {
      for (
        const [name, variable] of [["spatial-layout.json", "PETPLAY_SPATIAL_LAYOUT_PATH"], [
          "settings.json",
          "PETPLAY_SETTINGS_PATH",
        ]]
      ) {
        const copy = join(LOG_DIR, name);
        try {
          Deno.copyFileSync(join(CONFIG, name), copy);
        } catch {
          // No saved file yet: PetPlay starts from defaults.
        }
        env[variable] = copy;
      }
      isolateSettings(join(LOG_DIR, "settings.json"));
      if (options.displays === false) removeDisplays(join(LOG_DIR, "spatial-layout.json"));
      // Nobody meets a lab PetPlay, and nobody hears it.
      env.PETPLAY_STAGEFORGE_NETWORKING = "0";
      env.PETPLAY_MOD_DISCOVERY = "0";
      env.PETPLAY_SOUND = "0";
      env.PETPLAY_VRC_TRUST_PATH = join(LOG_DIR, "vrc-trust.json");
    }
    log(`starting PetPlay (${options.realConfig ? "real" : "scratch"} layout and settings)`);
    const releaseDirectory = join(ROOT, "_scratch", "perf", "release-session");
    if (executable) {
      await Deno.mkdir(releaseDirectory, { recursive: true });
      const bytes = await Deno.readFile(executable);
      const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((v) =>
        v.toString(16).padStart(2, "0")
      ).join("");
      await Deno.writeTextFile(
        join(releaseDirectory, "artifact.json"),
        JSON.stringify(
          {
            executable,
            sha256,
            started: new Date().toISOString(),
            displayProfile: options.displayProfile ?? "lab",
          },
          null,
          2,
        ),
      );
    }
    state.petplayPid = spawnLogged(
      executable ?? "deno",
      [
        ...(executable ? [] : [
          "run",
          "-A",
          "--unstable-webgpu",
          "--env-file",
          "--no-check",
          "petplay/petplay.ts",
          "dev",
          // Same dev loop as the SteamVR launch: saves that type-check hot-patch the lab's actors.
          "--watch-webxr",
        ]),
        "--agent-repl",
        "--openvr-reattach",
      ],
      "petplay.log",
      env,
      executable ? releaseDirectory : ROOT,
    );
    state.petplayStartTicks = processStartTicks(state.petplayPid) ?? undefined;
    state.startedAt = new Date().toISOString();
    writeState(state);
    await waitFor("the PetPlay agent REPL", health, 90_000, 1_000);
  }
  await waitFor(
    "PetPlay to attach to SteamVR",
    async () => (await supervisorPhase()) === "attached",
    60_000,
    1_000,
  );
  log("PetPlay attached");
  await waitFor("PetPlay's running scene and native input", sceneReady, 45_000, 500);
  if (options.vrchat !== false) {
    log("launching VRChat");
    const mode = await vrchat.launch();
    if (mode === "desktop") {
      throw new Error(
        "VRChat entered desktop mode: SteamVR startup/session failed; this is not a valid VR test run",
      );
    }
    if (
      !steamVrRunning() || pidsNamed("vrcompositor").length === 0 ||
      await supervisorPhase() !== "attached"
    ) {
      throw new Error(
        "SteamVR or PetPlay attachment was lost during VRChat startup; discard this attempt",
      );
    }
    log(`VRChat in a world (${mode})`);
    await waitFor("PetPlay scene/input after VRChat startup", sceneReady, 15_000, 500);
  }
}

/**
 * Order matters: vrserver will not exit while a client is connected, and a PetPlay server with
 * `--openvr-reattach` re-attaches right after `DETACHOPENVR`. So PetPlay is stopped, not detached.
 * A server this stack did not start is only stopped with `stopPetplay`; otherwise `down` refuses.
 */
export async function down(
  options: { stopPetplay?: boolean; log?: (line: string) => void } = {},
): Promise<void> {
  const log = options.log ?? console.log;
  if (vrchat.isRunning()) {
    log("quitting VRChat");
    await vrchat.quit();
  }
  const state = readState();
  const servers = pidsMatching("petplay/petplay.ts", "dev");
  // Compiled PetPlay rewrites argv[0] to ppvr. Detect its executable and explicit
  // server flag rather than depending on a source pathname in the command line.
  for (const entry of Deno.readDirSync("/proc")) {
    if (!/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    try {
      const executable = Deno.readLinkSync(`/proc/${pid}/exe`).split("/").at(-1)!;
      const argv = Deno.readTextFileSync(`/proc/${pid}/cmdline`).split("\0");
      if (
        /^petplay(?:[-.]|$)/.test(executable) && argv.includes("--agent-repl") &&
        processStartTicks(pid)
      ) servers.push(pid);
    } catch { /* Process exited. */ }
  }
  const ours = state.petplayPid != null &&
    (state.petplayStartTicks
      ? processStartTicks(state.petplayPid) === state.petplayStartTicks
      : servers.includes(state.petplayPid));
  if (servers.length > 0 && labRunning() && !ours && !options.stopPetplay) {
    throw new Error(
      `a PetPlay server this stack did not start is attached to the lab (pid ${
        servers.join(", ")
      }); ` +
        "stop it, or pass --stop-petplay",
    );
  }
  for (const pid of ours ? [state.petplayPid!] : options.stopPetplay ? servers : []) {
    log(`stopping PetPlay (pid ${pid})`);
    try {
      // A single-process SIGTERM shuts PetPlay down cleanly; a group signal does not.
      Deno.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
    await waitFor(
      "PetPlay to exit",
      () => processStartTicks(pid) == null,
      30_000,
    );
  }
  delete state.petplayPid;
  delete state.petplayStartTicks;
  writeState(state);
  for (const pid of pidsMatching("petplay-ovrdriver-lab-probe.ts")) Deno.kill(pid, "SIGTERM");
  for (const pid of pidsMatching("petplay-ovrdriver-lab.py", "run")) {
    if (Deno.readTextFileSync(`/proc/${pid}/comm`).trim().startsWith("python")) {
      log("stopping the lab (restores SteamVR settings)");
      Deno.kill(pid, "SIGINT");
    }
  }
  await waitFor("the lab to exit", () => !labRunning(), 60_000).catch(() => {});
  if (restorePending()) {
    // The lab gives up when SteamVR outlives its 15 s stop window; finish its job.
    for (const name of ["vrcompositor", "vrserver"]) {
      for (const pid of pidsNamed(name)) Deno.kill(pid, "SIGTERM");
    }
    await waitFor("SteamVR to exit", () => !steamVrRunning(), 30_000).catch(() => {});
    if (!steamVrRunning()) {
      const recover = await new Deno.Command("python3", {
        args: ["utils/petplay-ovrdriver-lab.py", "recover"],
        cwd: ROOT,
      }).output();
      log(
        new TextDecoder().decode(recover.stdout).trim() ||
          new TextDecoder().decode(recover.stderr).trim(),
      );
    }
  }
  log(
    restorePending()
      ? "lab settings NOT restored: stop SteamVR, then `python3 utils/petplay-ovrdriver-lab.py recover`"
      : "SteamVR settings restored",
  );
}

export function restorePending(): boolean {
  try {
    Deno.statSync(LAB_RESTORE);
    return true;
  } catch {
    return false;
  }
}

export async function status(): Promise<Record<string, unknown>> {
  return {
    lab: labRunning(),
    steamvr: steamVrRunning(),
    keepalive: pidsMatching("petplay-ovrdriver-lab-probe.ts").length > 0,
    petplay: (await health()) != null ? await supervisorPhase() : "not running",
    vrchat: vrchat.isRunning() ? (vrchat.inWorld() ? "in world" : "starting") : "not running",
    oscQueryPort: vrchat.isRunning() ? vrchat.oscQueryPort() : null,
  };
}

/**
 * A fresh VRChat session (menus and camera closed, avatar at spawn) that is actually presenting.
 * Restarting VRChat on the driver-direct lab sometimes takes vrcompositor down with it (SIGSEGV
 * in RADV right after the scene app exits; first seen 2026-10-18). When the compositor is gone
 * or VRChat never presents, the whole stack is restarted once, which also launches VRChat.
 * Recoveries are appended to `logs/vrlab/recoveries.log`.
 */
export async function freshVrchat(options: { log?: (line: string) => void } = {}): Promise<void> {
  const log = options.log ?? console.log;
  const { SyntheticDriver } = await import("./driver.ts");
  const { waitForScenePresent } = await import("./eye.ts");
  const presenting = async () => {
    if (pidsNamed("vrcompositor").length === 0) return "vrcompositor is not running";
    const driver = await SyntheticDriver.attach();
    try {
      await waitForScenePresent(driver, 120_000);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    } finally {
      driver.close();
    }
  };
  log("restarting VRChat");
  await vrchat.restart();
  const problem = await presenting();
  if (!problem) return;
  const line = `${
    new Date().toISOString()
  } after a VRChat restart: ${problem}; restarting the lab stack`;
  Deno.mkdirSync(LOG_DIR, { recursive: true });
  Deno.writeTextFileSync(join(LOG_DIR, "recoveries.log"), line + "\n", { append: true });
  log(line);
  await down({ log });
  await up({ log });
  const again = await presenting();
  if (again) throw new Error(`VRChat is still not presenting after a stack restart: ${again}`);
}
