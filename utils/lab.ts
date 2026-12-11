/**
 * Remote SteamVR lab: a headless synthetic SteamVR whose eyes stream to one tailnet website, for
 * a browser in 2D or WebXR. Plan and phases: markdown/lab/README.md.
 *
 * ```sh
 * deno task lab [up] [--no-petplay] [--size=WxH] [--hz=N] [--bitrate=BPS] [--port=N]
 *                    [--fov-tangents=L,R,U,D --ipd=M | --default-headset] [--replace-steamvr]
 * deno task lab down       # routes off, bridge, (PetPlay), keepalive, lab, gateway, worker
 * deno task lab status
 * deno task lab restart [worker|gateway|bridge|web|ui]   # just those, live (default all)
 * deno task lab pages                     # connected lab pages and their state (debug endpoint)
 * deno task lab eval [--page=N] '<code>'  # run an async function body in the pages, print results
 * ```
 *
 * Hot reload, as in PetPlay's dev loop: the bridge patches saved code into itself (stageforge
 * HotReload, after `deno task check`); `web` rebuilds the viewer on save, and the page hot-swaps
 * the 2D controller and XR presenter and reloads itself for the rest. The worker and gateway
 * restart with `lab restart`, SteamVR keeping its session; the driver swaps in each `zig build`
 * (submodules/petplay_ovrdriver/HOT-RELOAD.md).
 *
 * ```sh
 * ```
 *
 * Order: media worker → gateway → headless lab (its media socket feeds the worker) → keepalive →
 * pose bridge → PetPlay → `tailscale serve` routes. The site is
 * tailnet-only HTTPS (`tailscale serve`, never `funnel`): WebXR and WebTransport need a secure
 * context. One origin: the viewer at `/`, the pose bridge at `/xr`, the page's server-rendered UI
 * at `/ui` (`labui/`, restarted on every save there). Video goes straight to the
 * gateway over UDP 4470, through the tailnet by default; add `?media=<LAN IP>` at home.
 *
 * The headset's geometry (`XR_VIEWS`, printed by the bridge when a headset enters VR) is kept in
 * `logs/lab/headset.json` and used for the next start, so the synthetic eyes match the headset.
 * PetPlay starts as SteamVR itself would start it (`launch-petplay.sh` from `deno task
 * steamvr:register`: real settings and layout, `--watch-webxr`), as the `petplay-steamvr` user
 * unit, so it outlives the shell that ran `lab`. SteamVR doesn't autolaunch it in a lab session.
 * It follows SteamVR and stops with it; `lab down` stops it first. `--no-petplay` leaves it out.
 *
 * Driver-level `vrlab` commands (`hand`, `press`, `stick`, `osc`) work against this lab; `vrlab
 * eye` does not (no driver-direct buffers when headless).
 */
import { dirname, fromFileUrl, join } from "@std/path";
import {
  down as stackDown,
  ensureKeepalive,
  labRunning,
  processStartTicks,
  restorePending,
  spawnLogged,
  replaceDesktopSteamVr,
  steamVrRunning,
} from "./vrlab/stack.ts";
import { pidsMatching, pidsNamed, waitFor } from "./vrlab/util.ts";
import { health, supervisorPhase } from "./vrlab/petplay.ts";

const ROOT = join(dirname(fromFileUrl(import.meta.url)), "..");
const LOG_DIR = join(ROOT, "logs", "lab");
const STATE_PATH = join(LOG_DIR, "state.json");
const HEADSET_PATH = join(LOG_DIR, "headset.json");
const MEDIA = join(ROOT, "submodules/petplay_mediatransport/target/release/petplay-media");
const WEB_DIR = join(ROOT, "submodules/petplay_mediatransport/web");
const DRIVER_IPC = join(ROOT, "logs/ovrdriver-lab/ipc");
const BRIDGE_PORT = 3992;
const UI_PORT = 3994;
/** The page UI server's debug endpoint (`labui/server.ts`), loopback only. */
const UI_DEBUG_PORT = 3996; // not 3995: `deno task ui:web` defaults to it
const UI_ROUTE = { path: "/ui", target: `http://127.0.0.1:${UI_PORT}/ui` };
/**
 * Side by side, so each eye is 1920×1080: 2D shows one eye at 16:9 with square pixels, and a
 * headset gets its own views in the same picture (the eyes switch live; the picture can't).
 */
const DEFAULT_SIZE = "3840x1080";
const DEFAULT_BITRATE = "20000000";
/** The gateway's WebTransport port; it serves the viewer over HTTP on the next one. */
const GATEWAY_PORT = 4470;

type Owned = { pid: number; ticks: string | null };
type Route = { path: string; target: string };
type LabState = {
  host: string;
  port: number;
  url: string;
  lanUrl?: string;
  routes: Route[];
  processes: Record<string, Owned>;
  /** The worker's encoder settings, for restarting it. */
  media?: { hz: string; bitrate: string };
  /** The worker's loopback iroh endpoint, for (re)starting the gateway. */
  iroh?: { id: string; address: string };
  startedAt: string;
};
type Headset = { fovTangents: string; ipd: string };

const argv = Deno.args.filter((arg) => !arg.startsWith("--"));
const option = (name: string) =>
  Deno.args.find((arg) => arg.startsWith(`--${name}=`))?.split("=", 2)[1];
const flag = (name: string) => Deno.args.includes(`--${name}`);
const log = (line: string) => console.log(`lab: ${line}`);

function readState(): LabState | null {
  try {
    return JSON.parse(Deno.readTextFileSync(STATE_PATH));
  } catch {
    return null;
  }
}

function writeState(state: LabState): void {
  Deno.mkdirSync(LOG_DIR, { recursive: true });
  Deno.writeTextFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
}

/**
 * The gateway announces GATEWAY_READY only once the worker has answered; its single dial can
 * still fail (seen once at startup as "connect timed out after 30s"), so a failed start is
 * retried.
 */
async function startGateway(state: LabState, save: () => void): Promise<void> {
  const { id, address } = state.iroh!;
  for (let attempt = 1;; attempt++) {
    log(attempt === 1 ? "starting the gateway" : `restarting the gateway (attempt ${attempt})`);
    state.processes.gateway = own(spawnLogged(MEDIA, [
      "gateway",
      `iroh://${id}/`,
      address,
      `0.0.0.0:${GATEWAY_PORT}`,
    ], freshLog("gateway")));
    save();
    try {
      await waitForLog("gateway", /GATEWAY_READY/, state.processes.gateway, 40_000);
      return;
    } catch (error) {
      await stop("gateway", state.processes.gateway);
      if (attempt === 3) throw error;
      log(`gateway failed: ${readLog("gateway.log").trim().split("\n").at(-1)}`);
    }
  }
}

const MEDIA_SOCKET = join(LOG_DIR, "media.sock");

/** The encoder: takes the compositor's frames on the media socket, serves them over iroh. */
async function startWorker(state: LabState, save: () => void): Promise<void> {
  const media = state.media ?? { hz: "72", bitrate: DEFAULT_BITRATE };
  try {
    Deno.removeSync(MEDIA_SOCKET);
  } catch { /* Not there. */ }
  log("starting the media worker");
  state.processes.worker = own(spawnLogged(MEDIA, [
    MEDIA_SOCKET,
    "-",
    "127.0.0.1:4450",
    "--iroh-local",
    "--fps",
    media.hz,
    "--bitrate",
    media.bitrate,
    "--pose-ring",
    join(DRIVER_IPC, "hmd-poses"),
  ], freshLog("worker")));
  save();
  const [, id, address] = await waitForLog(
    "worker",
    /IROH_READY id=(\S+) address=(\S+)/,
    state.processes.worker,
    12_000,
  );
  await waitFor(
    "the media socket",
    () => {
      try {
        return Deno.statSync(MEDIA_SOCKET);
      } catch {
        return null; // Not created yet.
      }
    },
    5_000,
    100,
  );
  state.iroh = { id, address };
  save();
}

async function startBridge(state: LabState, save: () => void): Promise<void> {
  log("starting the pose bridge");
  state.processes.bridge = own(spawnLogged("deno", [
    "run",
    "-A",
    "utils/xr-client-bridge.ts",
    "--port",
    String(BRIDGE_PORT),
    "--origin",
    `https://${state.host}:${state.port}`,
    "--driver-socket",
    join(DRIVER_IPC, "control.sock"),
  ], freshLog("bridge")));
  save();
  await waitForLog("bridge", /XR_BRIDGE_READY/, state.processes.bridge, 20_000);
}

/**
 * Rebuilds the viewer on every save (`bun build --watch`). The page hot-swaps the modules built
 * for it (presenter, 2D controller) and reloads itself for the rest; the gateway serves each
 * request from disk, so nothing else restarts.
 */
async function startWeb(state: LabState, save: () => void): Promise<void> {
  log("watching the viewer sources");
  state.processes.web = own(spawnLogged("bun", ["run", "watch"], freshLog("web"), {}, WEB_DIR));
  save();
  await waitForLog("web", /Bundled|\.js/, state.processes.web, 20_000);
}

/**
 * The page's UI server (`labui/server.ts`), under `deno run --watch` so a save restarts it; pages
 * reconnect and swap in the new overlay. A lab started before it existed gets its route here.
 */
async function startUi(state: LabState, save: () => void): Promise<void> {
  log("starting the page UI server");
  state.processes.ui = own(spawnLogged("deno", [
    "run",
    "-A",
    "--watch=labui/,rdp/classes/,web/scene-stream/",
    "labui/server.ts",
    "--port",
    String(UI_PORT),
    "--debug-port",
    String(UI_DEBUG_PORT),
    "--origin",
    `https://${state.host}:${state.port}`,
  ], freshLog("ui")));
  save();
  await waitForLog("ui", /LAB_UI_READY/, state.processes.ui, 120_000);
  if (state.routes.length && !state.routes.some((route) => route.path === UI_ROUTE.path)) {
    await run("tailscale", [
      "serve",
      "--bg",
      `--https=${state.port}`,
      `--set-path=${UI_ROUTE.path}`,
      UI_ROUTE.target,
    ]);
    state.routes.push(UI_ROUTE);
    save();
  }
}

/** Pieces that can be restarted alone in a running lab (after a code change, or a crash). */
const RESTARTABLE: Record<string, (state: LabState, save: () => void) => Promise<void>> = {
  // The compositor's export reconnects to the same socket path by itself; the new worker has a
  // new iroh address, so its gateway follows. First, so a gateway restart finds it running.
  worker: async (state, save) => {
    await startWorker(state, save);
    await stop("gateway", state.processes.gateway);
    await startGateway(state, save);
  },
  gateway: startGateway,
  bridge: startBridge,
  web: startWeb,
  ui: startUi,
};

async function restart(names: string[]): Promise<void> {
  const state = readState();
  if (!state || !labRunning()) throw new Error("no lab is running: `deno task lab` first");
  if (!names.length) names = Object.keys(RESTARTABLE).filter((name) => name !== "gateway");
  for (const name of names) {
    if (!RESTARTABLE[name]) {
      throw new Error(`can restart ${Object.keys(RESTARTABLE).join(", ")}, not ${name}`);
    }
    // The gateway's routes and the bridge's driver hold survive: a browser reconnects.
    await stop(name, state.processes[name]);
    await RESTARTABLE[name](state, () => writeState(state));
  }
  printUrls(state);
}

function alive(owned: Owned | undefined): boolean {
  return owned != null && processStartTicks(owned.pid) != null &&
    (owned.ticks == null || processStartTicks(owned.pid) === owned.ticks);
}

function own(pid: number): Owned {
  return { pid, ticks: processStartTicks(pid) };
}

/**
 * A process's log path, emptied first. Waiting reads the log for the ready line, and the first
 * read can come before the new process truncates it: a previous run's line (a dead worker's
 * iroh address) would be taken for the new one's.
 */
function freshLog(name: string): string {
  if (name === "bridge") rememberHeadset(); // Its XR_VIEWS outlive the log.
  const path = join(LOG_DIR, `${name}.log`);
  try {
    Deno.removeSync(path);
  } catch { /* First run. */ }
  return path;
}

function readLog(name: string): string {
  try {
    return Deno.readTextFileSync(join(LOG_DIR, name));
  } catch {
    return "";
  }
}

async function run(command: string, args: string[]): Promise<string> {
  const result = await new Deno.Command(command, { args, stdout: "piped", stderr: "piped" })
    .output();
  const text = new TextDecoder();
  if (!result.success) {
    throw new Error(`${command} ${args.join(" ")}: ${text.decode(result.stderr).trim()}`);
  }
  return text.decode(result.stdout);
}

const PETPLAY_LAUNCHER = join(
  Deno.env.get("HOME") ?? "",
  ".local/share/petplay/steamvr/launch-petplay.sh",
);
const PETPLAY_UNIT = "petplay-steamvr";

/** PetPlay, launched the way SteamVR launches it (see the header). */
async function startPetplay(): Promise<void> {
  if (await health() != null) return log("PetPlay is already running");
  try {
    Deno.statSync(PETPLAY_LAUNCHER);
  } catch {
    return log(`no ${PETPLAY_LAUNCHER}: run \`deno task steamvr:register\` once to have PetPlay`);
  }
  const active = await new Deno.Command("systemctl", {
    args: ["--user", "is-active", "--quiet", PETPLAY_UNIT],
  }).output();
  if (active.success) return log(`PetPlay is starting (${PETPLAY_UNIT})`);
  await new Deno.Command("systemctl", { args: ["--user", "reset-failed", PETPLAY_UNIT] }).output();
  await run("systemd-run", [
    "--user",
    `--unit=${PETPLAY_UNIT}`,
    "--collect",
    "--setenv=STEAMVR_APPKEY=petplay.overlay",
    PETPLAY_LAUNCHER,
  ]);
  log(`starting PetPlay (${PETPLAY_UNIT}; log ~/.local/state/petplay/steamvr-launch.log)`);
}

/** This machine's MagicDNS name and tailnet IPv4. */
async function tailnet(): Promise<{ host: string; ip: string }> {
  const status = JSON.parse(await run("tailscale", ["status", "--json"]));
  const host = String(status.Self?.DNSName ?? "").replace(/\.$/, "");
  const ip = (status.Self?.TailscaleIPs as string[] | undefined)?.find((a) => a.includes("."));
  if (!host || !ip) throw new Error("Tailscale is not up (no MagicDNS name or tailnet IP)");
  return { host, ip };
}

/** The address the default route leaves from, for the LAN URL. */
async function lanAddress(): Promise<string | undefined> {
  try {
    const [route] = JSON.parse(await run("ip", ["-j", "-4", "route", "get", "1.1.1.1"]));
    return route?.prefsrc;
  } catch {
    return undefined;
  }
}

/** The proxy target currently mounted at `path` on `host:port`, if any. */
async function servedAt(host: string, port: number, path: string): Promise<string | undefined> {
  const config = JSON.parse(await run("tailscale", ["serve", "status", "--json"]) || "{}");
  return config.Web?.[`${host}:${port}`]?.Handlers?.[path]?.Proxy;
}

/** Remembers the last headset's views from the bridge log, before a new bridge overwrites it. */
function rememberHeadset(): Headset | null {
  const line = readLog("bridge.log").split("\n").findLast((l) => l.startsWith("XR_VIEWS"));
  if (line) {
    const profile = JSON.parse(line.slice(line.indexOf("=") + 1));
    const headset: Headset = {
      fovTangents: [profile.fovTanLeft, profile.fovTanRight, profile.fovTanUp, profile.fovTanDown]
        .join(","),
      ipd: String(profile.ipdMeters),
    };
    Deno.mkdirSync(LOG_DIR, { recursive: true });
    Deno.writeTextFileSync(HEADSET_PATH, JSON.stringify(headset, null, 2) + "\n");
  }
  try {
    return JSON.parse(Deno.readTextFileSync(HEADSET_PATH));
  } catch {
    return null;
  }
}

function waitForLog(name: string, pattern: RegExp, owned: Owned, timeoutMs: number) {
  return waitFor(
    `${name} (logs/lab/${name}.log)`,
    () => {
      if (!alive(owned)) throw new Error(`${name} exited: see logs/lab/${name}.log`);
      return readLog(`${name}.log`).match(pattern);
    },
    timeoutMs,
    100,
  );
}

async function stop(name: string, owned: Owned | undefined): Promise<void> {
  if (!owned || !alive(owned)) return;
  log(`stopping ${name} (pid ${owned.pid})`);
  try {
    Deno.kill(owned.pid, "SIGTERM");
  } catch { /* Already gone. */ }
  try {
    await waitFor(`${name} to exit`, () => !alive(owned), 5_000, 100);
  } catch {
    Deno.kill(owned.pid, "SIGKILL");
  }
}

async function up(): Promise<void> {
  const previous = readState();
  if (
    previous && labRunning() && Object.values(previous.processes).every(alive) &&
    Object.keys(RESTARTABLE).every((name) => previous.processes[name])
  ) {
    log("already running");
    if (!flag("no-petplay")) await startPetplay();
    printUrls(previous);
    return;
  }
  let dead = previous && labRunning()
    ? Object.keys(RESTARTABLE).filter((name) => !alive(previous.processes[name]))
    : [];
  // A worker restart brings its gateway back too.
  if (dead.includes("worker")) dead = dead.filter((name) => name !== "gateway");
  if (previous?.iroh && dead.length) {
    // Only restartable pieces went down: bring them back on the same lab and worker.
    log(`${dead.join(" and ")} not running`);
    await restart(dead);
    return;
  }
  if (previous) {
    const anyAlive = labRunning() || Object.values(previous.processes).some(alive);
    log(
      anyAlive
        ? "previous lab partly running; cleaning up before starting"
        : "cleaning up stale lab state",
    );
    await down();
  }
  if (labRunning()) {
    throw new Error("a vrlab lab is running (not headless): `deno task vrlab down` first");
  }
  if (steamVrRunning()) await replaceDesktopSteamVr(flag("replace-steamvr"), log);
  if (restorePending()) {
    log("recovering SteamVR settings left by a previous lab");
    await run("python3", ["utils/petplay-ovrdriver-lab.py", "recover"]);
  }
  await Deno.stat(MEDIA).catch(() => {
    throw new Error(`no ${MEDIA}: cargo build --release in submodules/petplay_mediatransport`);
  });

  const { host } = await tailnet();
  const port = Number(option("port") ?? 8449);
  const routes: Route[] = [
    { path: "/", target: `http://127.0.0.1:${GATEWAY_PORT + 1}` },
    { path: "/xr", target: `http://127.0.0.1:${BRIDGE_PORT}/xr` },
    UI_ROUTE,
  ];
  for (const route of routes) {
    const existing = await servedAt(host, port, route.path);
    if (existing && existing !== route.target) {
      throw new Error(`https://${host}:${port}${route.path} already proxies ${existing}`);
    }
  }

  const hz = option("hz") ?? "72";
  const headset = flag("default-headset") ? null : rememberHeadset();
  const fovTangents = option("fov-tangents") ?? headset?.fovTangents;
  const ipd = option("ipd") ?? headset?.ipd;
  const state: LabState = {
    host,
    port,
    url: `https://${host}:${port}/`,
    routes: [],
    processes: {},
    startedAt: new Date().toISOString(),
  };
  const lan = await lanAddress();
  if (lan) state.lanUrl = `${state.url}?media=${lan}`;
  const save = () => writeState(state);
  try {
    state.media = { hz, bitrate: option("bitrate") ?? DEFAULT_BITRATE };
    await startWorker(state, save);
    await startGateway(state, save);

    log(
      `starting headless SteamVR (${option("size") ?? DEFAULT_SIZE}@${hz}` +
        (fovTangents ? `, headset fov ${fovTangents} ipd ${ipd}` : ", default eyes") + ")",
    );
    spawnLogged("python3", [
      "utils/petplay-ovrdriver-lab.py",
      "run",
      "--headless-display",
      "--media-socket",
      MEDIA_SOCKET,
      "--direct-server",
      "--x11-compositor",
      "--guard-monitor",
      "--touch-controllers",
      "--refresh-hz",
      hz,
      "--headless-size",
      option("size") ?? DEFAULT_SIZE,
      "--seconds",
      "0",
      ...(fovTangents ? ["--fov-tangents", fovTangents] : []),
      ...(ipd ? ["--ipd", ipd] : []),
    ], freshLog("lab"));
    await waitFor(
      "vrcompositor (logs/lab/lab.log)",
      () => pidsNamed("vrcompositor").length > 0,
      40_000,
      200,
    );
    await ensureKeepalive(log);

    await startBridge(state, save);
    await startWeb(state, save);
    await startUi(state, save);

    if (!flag("no-petplay")) await startPetplay();

    for (const route of routes) {
      await run("tailscale", [
        "serve",
        "--bg",
        `--https=${port}`,
        `--set-path=${route.path}`,
        route.target,
      ]);
      state.routes.push(route);
      save();
    }
    await startShutdownGuard();
  } catch (error) {
    log(`start failed: ${error instanceof Error ? error.message : error}; cleaning up`);
    await down().catch((cleanup) => log(`cleanup: ${cleanup}`));
    throw error;
  }
  log("up");
  printUrls(state);
}

const LAB_GUARD_UNIT = "petplay-lab-shutdown-guard";

async function startShutdownGuard(): Promise<void> {
  if (Deno.build.os !== "linux") return;
  try {
    // Stop any lingering guard from an earlier run first.
    await new Deno.Command("systemctl", {
      args: ["--user", "stop", LAB_GUARD_UNIT],
      stdout: "null",
      stderr: "null",
    }).output();
    const res = await new Deno.Command("systemd-run", {
      args: [
        "--user",
        `--unit=${LAB_GUARD_UNIT}`,
        "--collect",
        "--property=TimeoutStopSec=30",
        `--working-directory=${Deno.cwd()}`,
        Deno.execPath(),
        "run",
        "-A",
        "--no-check",
        "utils/lab.ts",
        "guard",
      ],
      stdout: "null",
      stderr: "null",
    }).output();
    if (!res.success) log("note: systemd shutdown guard unavailable");
  } catch {
    // Non-systemd environment; startup auto-recovery still handles unclean exits.
  }
}

async function stopShutdownGuard(): Promise<void> {
  if (Deno.build.os !== "linux") return;
  try {
    await new Deno.Command("systemctl", {
      args: ["--user", "stop", LAB_GUARD_UNIT],
      stdout: "null",
      stderr: "null",
    }).output();
  } catch { /* Best effort. */ }
}

/** Idle systemd-managed guard: runs graceful `down()` when the session shuts down (SIGTERM). */
async function guard(): Promise<void> {
  let shuttingDown = false;
  await new Promise<void>((resolve) => {
    const onSignal = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      resolve();
    };
    Deno.addSignalListener("SIGTERM", onSignal);
    Deno.addSignalListener("SIGINT", onSignal);
  });
  log("shutdown signal received; tearing down lab gracefully");
  try {
    await down({ skipGuardStop: true });
  } catch (error) {
    log(`graceful shutdown error: ${error instanceof Error ? error.message : error}`);
  }
  Deno.exit(0);
}

function printUrls(state: LabState): void {
  console.log(`OPEN ${state.url}`);
  if (state.lanUrl) console.log(`LAN  ${state.lanUrl}   (video straight over the LAN)`);
}

async function down(options?: { skipGuardStop?: boolean }): Promise<void> {
  const state = readState();
  rememberHeadset();
  if (state) {
    for (const route of [...state.routes].reverse()) {
      // Only take down what still points at this lab.
      if (await servedAt(state.host, state.port, route.path) === route.target) {
        await run("tailscale", [
          "serve",
          `--https=${state.port}`,
          `--set-path=${route.path}`,
          "off",
        ]);
      }
    }
    await stop("bridge", state.processes.bridge);
  }
  if (labRunning() || pidsMatching("petplay-ovrdriver-lab-probe.ts").length > 0) {
    // PetPlay is attached to this SteamVR and goes with it.
    await stackDown({ log, stopPetplay: true });
  }
  if (state) {
    await stop("ui", state.processes.ui);
    await stop("web", state.processes.web);
    await stop("gateway", state.processes.gateway);
    await stop("worker", state.processes.worker);
  }
  try {
    Deno.removeSync(STATE_PATH);
  } catch { /* Nothing was running. */ }
  if (!options?.skipGuardStop) {
    await stopShutdownGuard();
  }
  log("down");
}

async function status(): Promise<void> {
  const state = readState();
  const headset = rememberHeadset();
  const petplay = (await health()) != null ? await supervisorPhase() : "not running";
  console.log(JSON.stringify(
    {
      url: state?.url ?? null,
      lanUrl: state?.lanUrl ?? null,
      lab: labRunning(),
      steamvr: steamVrRunning(),
      keepalive: pidsMatching("petplay-ovrdriver-lab-probe.ts").length > 0,
      worker: alive(state?.processes.worker),
      gateway: alive(state?.processes.gateway),
      bridge: alive(state?.processes.bridge),
      web: alive(state?.processes.web),
      headsetConnected: alive(state?.processes.bridge) && (
        readLog("bridge.log").split("\n").findLast((l) =>
          /^XR_BRIDGE_(CONNECTED|RELEASED)/.test(l)
        )?.startsWith("XR_BRIDGE_CONNECTED") ?? false
      ),
      petplay,
      headset,
    },
    null,
    2,
  ));
}

switch (argv[0] ?? "up") {
  case "up":
    await up();
    break;
  case "down":
    await down();
    break;
  case "status":
    await status();
    break;
  case "restart":
    await restart(argv.slice(1));
    break;
  case "guard":
    await guard();
    break;
  case "pages":
    console.log(JSON.stringify(await (await fetch(`http://127.0.0.1:${UI_DEBUG_PORT}/pages`)).json(), null, 2));
    break;
  case "eval": {
    // `lab eval [--page=N] '<async function body>'`: runs in the connected lab pages.
    const page = argv.find((a) => a.startsWith("--page="))?.slice("--page=".length);
    const code = argv.slice(1).filter((a) => !a.startsWith("--page=")).join(" ");
    const response = await fetch(`http://127.0.0.1:${UI_DEBUG_PORT}/eval`, {
      method: "POST",
      body: JSON.stringify({ code, ...(page ? { page: Number(page) } : {}) }),
    });
    console.log(JSON.stringify(await response.json(), null, 2));
    break;
  }
  default:
    console.error(
      "usage: deno task lab [up|down|status|restart [gateway|bridge]|pages|eval '<code>']  (see utils/lab.ts)",
    );
    Deno.exit(2);
}
