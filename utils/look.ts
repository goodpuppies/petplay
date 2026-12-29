/**
 * Lets an agent look at PetPlay while it works on it: an instance of its own, silent, offline and
 * on scratch files, that takes saved code in while it runs, and pictures of anything in it from any
 * side. See `docs/development/look.md`.
 *
 * ```sh
 * deno task look shot wrist                  # starts the instance when there is none
 * deno task look sheet wrist                 # the same thing from six sides, in one picture
 * deno task look do 'await t.clickWristMenu(WRIST_MAIN.settings)'
 * deno task look down
 * ```
 */
import { dirname, fromFileUrl, join, relative, toFileUrl } from "@std/path";
import { Buffer } from "node:buffer";
import { PNG } from "pngjs";
import type { CaptureCamera } from "../petplay/desktopView.ts";
import {
  RECORDING_DEFAULTS,
  recordingFlags,
  startRecording,
} from "../petplay/recording.ts";
import { BUILTIN_MOD_DIRS, DEFAULT_DISABLED_BUILTIN_MODS } from "../classes/mods/builtinMods.ts";
import {
  type Aimed,
  type FoundTarget,
  type ShotRequest,
  TARGET_HELP,
  VIEW_HELP,
} from "./look/inScene.ts";
import type { PlaytestStepResult } from "./playtest.ts";
import { slowClockEnv } from "./look/slowClock.ts";

const HELP = `deno task look <command> [--port=3990]

  shot [target]      PNG of the target (default: all), framed to fit
                     --from=<view> --distance=<m> --fov=40 --size=1280x720
                     --background=<#rrggbb> --path=<file.png> --no-user
                     --wrist keeps the wrist menu in pictures of something else; \`eye\` always
                     does, and so does everything once \`t.faceWristMenu()\` has raised it
  sheet [target]     one PNG of it from six sides; --from=<view> <view> ... picks them
  list               what there is to look at: names, places, sizes; --texts adds the texts shown
  do '<code>'        runs code as a playtest step (\`t\`, \`expect\`, \`frames\`, \`waitFor\`, \`host\`,
                     \`WRIST_MAIN\`, ... as in tests/playtest/); \`return\` prints a value
  play <script>      runs tests/playtest/<script>.ts in it; --until=<step> stops after that step
  film <name>        films/<name>.ts as an mp4 and a sheet of moments from it, on an instance of its
                     own; --size=1920x1080 --fps=60 --path=<file.mp4>
                     --slow=4: filmed that much slower than it plays, more if frames are missed
  up                 starts the instance; --mods=toaster,... turns mods on (none by default)
  down               stops it. --fresh on any command starts it over
  status

  target  ${TARGET_HELP}
  view    ${VIEW_HELP}`;

const DEFAULT_PORT = 3990;
/** A film's instance is this much further than the one agents look at, which it leaves alone. */
const FILM_PORT_OFFSET = 100;
/** Seconds to film one second in: first, and at most when frames are missed. */
const FILM_SLOWNESS = 4;
const MAX_FILM_SLOWNESS = 16;
const FILM_SHEET = { columns: 3, rows: 4, width: 640 };
const START_TIMEOUT_MS = 90_000;
const SHEET_VIEWS = ["eye", "front", "corner", "left", "right", "above"];
/** A save is type-checked and loaded within this, or nothing running uses it. */
const RELOAD_MS = 5_000;
const RELOAD_ERROR_LINES = 12;
/** Between the pictures of a sheet, in pixels. */
const SHEET_GAP = 6;

const root = join(dirname(fromFileUrl(import.meta.url)), "..");
const flags = new Map<string, string>();
const words: string[] = [];
for (const arg of Deno.args) {
  const [, name, value] = /^--([\w-]+)(?:=(.*))?$/s.exec(arg) ?? [];
  if (name) flags.set(name, value ?? "");
  else words.push(arg);
}
const command = words.shift() ?? "help";

const port = Number(flags.get("port") ?? Deno.env.get("PETPLAY_LOOK_PORT") ?? DEFAULT_PORT) +
  (command === "film" ? FILM_PORT_OFFSET : 0);
if (!Number.isInteger(port) || port < 1024) throw new Error("bad --port");
/** Of the instance's clock (`look/slowClock.ts`): its seconds take this many. */
let slowness = 1;
const base = `http://127.0.0.1:${port}`;
const dir = join(root, "_scratch", "look", String(port));
const logPath = join(dir, "server.log");
const unit = `petplay-look-${port}`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function post(
  path: string,
  body: { timeoutMs: number } & Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    // The server gives up first, unless it hangs itself.
    signal: AbortSignal.timeout(body.timeoutMs * slowness + 5_000),
  });
  return await response.json();
}

async function send<T>(
  target: string,
  type: string,
  payload: unknown = null,
  timeoutMs = 30_000,
): Promise<T> {
  const body = await post("/message", { target, type, payload, reply: true, timeoutMs });
  if (body.ok !== true) throw new Error(`${type} failed: ${JSON.stringify(body.error ?? body)}`);
  return body.result as T;
}

/** Runs `code` in `webxr`. Its result comes back through a file: the REPL only describes values. */
async function evaluate<T>(code: string, timeoutMs = 30_000): Promise<T> {
  const path = await Deno.makeTempFile({ dir, prefix: "result-", suffix: ".json" });
  try {
    const body = await post("/eval", {
      target: "webxr",
      timeoutMs,
      code: `const value = await (async () => { ${code} })();
        await Deno.writeTextFile(${JSON.stringify(path)}, JSON.stringify(value ?? null));`,
    }) as { result?: { ok?: boolean; error?: string }; error?: unknown };
    if (body.result?.ok !== true) {
      const error = body.result?.error ?? JSON.stringify(body.error ?? body);
      // The first line says it; the rest is the REPL's own stack.
      throw new Error(error.split("\n    at ")[0]);
    }
    return JSON.parse(await Deno.readTextFile(path)) as T;
  } finally {
    await Deno.remove(path).catch(() => {});
  }
}

/** Calls an export of `look/inScene.ts` in the scene. */
async function inScene<T>(name: string, ...args: unknown[]): Promise<T> {
  const file = join(root, "utils", "look", "inScene.ts");
  // A module is loaded once per URL, so a changed one needs another.
  const version = (await Deno.stat(file)).mtime?.getTime() ?? 0;
  const url = `${toFileUrl(file).href}?v=${version}`;
  const list = ["host", ...args.map((arg) => JSON.stringify(arg))].join(", ");
  return await evaluate<T>(
    `return await (await import(${JSON.stringify(url)})).${name}(${list});`,
  );
}

async function actors(): Promise<Record<string, string> | null> {
  try {
    const response = await fetch(`${base}/registry`, { signal: AbortSignal.timeout(3_000) });
    return ((await response.json()) as { actors?: Record<string, string> }).actors ?? null;
  } catch {
    return null;
  }
}

/** Refuses anything on the port that `look` did not start: it could be someone's own PetPlay. */
async function running(): Promise<boolean> {
  if (!await actors()) return false;
  const ours = await evaluateSettingsPath();
  if (ours !== join(dir, "settings.json")) {
    throw new Error(`port ${port} has a PetPlay that is not from \`look\`; pick another --port`);
  }
  return true;
}

async function evaluateSettingsPath(): Promise<string | null> {
  await Deno.mkdir(dir, { recursive: true });
  return await evaluate<string | null>(
    `return Deno.env.get("PETPLAY_SETTINGS_PATH") ?? null;`,
  ).catch(() => null);
}

async function run(name: string, args: string[]): Promise<boolean> {
  try {
    return (await new Deno.Command(name, { args, stdout: "null", stderr: "null" }).output())
      .success;
  } catch {
    return false;
  }
}

async function start(): Promise<void> {
  await Deno.remove(dir, { recursive: true }).catch(() => {});
  await Deno.mkdir(dir, { recursive: true });
  const mods = (flags.get("mods") ?? "").split(",").filter(Boolean);
  const builtin = BUILTIN_MOD_DIRS.map((path) => path.split("/").pop()!);
  const unknown = mods.filter((id) => !builtin.includes(id));
  if (unknown.length > 0) throw new Error(`no mod ${unknown.join(", ")}; have ${builtin.join(", ")}`);
  // The user's own mods stay out, whatever they are called.
  await Deno.writeTextFile(
    join(dir, "settings.json"),
    JSON.stringify({
      userMods: mods.length > 0,
      disabledMods: builtin.filter((id) => !mods.includes(id)),
      offeredMods: DEFAULT_DISABLED_BUILTIN_MODS,
      stageforgeNetworking: false,
      desktopNotifications: false,
    }),
  );
  const env: Record<string, string> = {
    // Nobody meets a test instance, and nobody hears it.
    PETPLAY_STAGEFORGE_NETWORKING: "0",
    PETPLAY_MOD_DISCOVERY: "0",
    PETPLAY_SOUND: "0",
    // Nor does it see the desktop's notifications and the music playing, or press pause on it.
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null",
    PETPLAY_VRC_TRUST_PATH: join(dir, "vrc-trust.json"),
    PETPLAY_SPATIAL_LAYOUT_PATH: join(dir, "spatial-layout.json"),
    PETPLAY_SETTINGS_PATH: join(dir, "settings.json"),
    ...(slowness === 1 ? {} : slowClockEnv(slowness)),
  };
  const slowClock = toFileUrl(join(root, "utils", "look", "slowClock.ts")).href;
  const args = [
    ...["run", ...(slowness === 1 ? [] : [`--preload=${slowClock}`]), "-A", "--unstable-webgpu", "--env-file", "--no-check", "petplay/petplay.ts", "dev"],
    ...["--novr", "--agent-repl", `--agent-repl-port=${port}`],
    // Twice a video's rate, so that motion in it is even.
    "--webxr-polyfill-hz=120",
    // A film is of the code as it was at its start.
    ...(command === "film" ? [] : ["--watch-webxr"]),
  ];
  const log = await Deno.open(logPath, { create: true, write: true, truncate: true });
  log.close();
  // As a user unit it outlives the agent harness that ran this command, which takes its own
  // children down with it.
  const kept = ["PATH", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"].flatMap((name) => {
    const value = Deno.env.get(name);
    return value ? [`--setenv=${name}=${value}`] : [];
  });
  const asUnit = Deno.build.os === "linux" && await run("systemd-run", [
    // Behind the PetPlay and the game of whoever is in VR meanwhile.
    ...["--user", `--unit=${unit}`, "--collect", "--nice=10", `--working-directory=${root}`, ...kept],
    ...Object.entries(env).map(([name, value]) => `--setenv=${name}=${value}`),
    ...["-p", `StandardOutput=append:${logPath}`, "-p", `StandardError=append:${logPath}`],
    ...[Deno.execPath(), ...args],
  ]);
  if (!asUnit) {
    new Deno.Command(Deno.execPath(), {
      ...{ args, env, cwd: root, detached: true },
      ...{ stdin: "null", stdout: "null", stderr: "null" },
    }).spawn().unref();
  }
  const deadline = Date.now() + START_TIMEOUT_MS;
  let last = "";
  while (Date.now() < deadline) {
    await sleep(400);
    if (asUnit && !await run("systemctl", ["--user", "is-active", "--quiet", unit])) {
      throw new Error(`the instance stopped while starting; see ${logPath}`);
    }
    if (!(await actors())?.webxr) continue;
    try {
      await inScene("setUp");
      return;
    } catch (error) {
      last = messageOf(error);
    }
  }
  throw new Error(`the instance did not come up (${last}); see ${logPath}`);
}

async function stop(): Promise<boolean> {
  if (!await running()) return false;
  // A child of the harness has no unit; its process knows how to leave by itself.
  if (!await run("systemctl", ["--user", "stop", unit])) {
    await evaluate(`Deno.kill(Deno.pid, "SIGTERM");`).catch(() => {});
  }
  for (let i = 0; i < 50 && await actors(); i++) await sleep(200);
  return true;
}

/** When the newest of PetPlay's sources was saved. */
function newestSource(): number {
  let newest = 0;
  const walk = (path: string) => {
    for (const entry of Deno.readDirSync(path)) {
      const child = join(path, entry.name);
      if (entry.isDirectory) walk(child);
      else if (/\.tsx?$/.test(entry.name)) {
        newest = Math.max(newest, Deno.statSync(child).mtime?.getTime() ?? 0);
      }
    }
  };
  for (const name of ["classes", "petplay", "mods"]) walk(join(root, name));
  return newest;
}

/** What has been taken in so far: the newest source, and how much of the log has been read. */
type Seen = { source: number; log: number };
const seenPath = join(dir, "seen.json");

async function markSeen(): Promise<void> {
  const seen: Seen = { source: newestSource(), log: (await Deno.stat(logPath)).size };
  await Deno.writeTextFile(seenPath, JSON.stringify(seen));
}

/** The hot reload outcomes logged since byte `from`, each with what follows it (an error). */
async function reloads(from: number): Promise<string[]> {
  const text = new TextDecoder().decode((await Deno.readFile(logPath)).subarray(from));
  return text.split(/^(?=.*\[hot\] )/m).filter((part) => /^.*\[hot\] (?!watching)/.test(part))
    .map((part) => {
      const [first, ...rest] = part.trimEnd().split("\n");
      const failed = !/: (patched|reloaded|replaced) /.test(first!);
      return [first!.replace(/^.*\[hot\] /, ""), ...(failed ? rest.slice(0, RELOAD_ERROR_LINES) : [])]
        .join("\n  ");
    });
}

/** Lets code saved a moment ago arrive, and says what became of it. */
async function takeInSavedCode(): Promise<void> {
  const seen = await Deno.readTextFile(seenPath).then(JSON.parse, () => null) as Seen | null;
  if (!seen) return await markSeen();
  const source = newestSource();
  let outcomes = await reloads(seen.log);
  while (source > seen.source && outcomes.length === 0 && Date.now() < source + RELOAD_MS) {
    await sleep(100);
    outcomes = await reloads(seen.log);
  }
  if (outcomes.length === 0 && source <= seen.source) return;
  for (const outcome of outcomes) console.log(`hot reload: ${outcome}`);
  if (outcomes.length === 0) console.log("hot reload: nothing running uses what was saved");
  await markSeen();
  if (outcomes.some((outcome) => / reloaded webxr@/.test(outcome))) {
    // The view would go on showing the old scene for some seconds.
    await send("main", "STOPDESKTOPVIEW");
  }
}

async function ensure(): Promise<void> {
  if (flags.has("fresh")) await stop();
  if (await running()) {
    if (flags.has("mods")) throw new Error("--mods needs a new instance: add --fresh");
    await takeInSavedCode();
    // Again after `webxr` was reloaded, which loses it and takes a moment.
    const deadline = Date.now() + 15_000;
    while (true) {
      try {
        return await inScene("setUp");
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await sleep(200);
      }
    }
  }
  const started = performance.now();
  await start();
  await markSeen();
  console.log(`started on :${port} in ${((performance.now() - started) / 1000).toFixed(1)} s`);
}

function pair(name: string, fallback: readonly [number, number]): [number, number] {
  const values = flags.get(name)?.split(/[x,]/).map(Number) ?? [...fallback];
  if (values.length !== 2 || !values.every((value) => value > 0)) throw new Error(`bad --${name}`);
  return [Math.round(values[0]!), Math.round(values[1]!)];
}

function positive(name: string): number | undefined {
  if (!flags.has(name)) return undefined;
  const value = Number(flags.get(name));
  if (!(value > 0)) throw new Error(`bad --${name}`);
  return value;
}

function background(): CaptureCamera["background"] {
  const color = /^#([0-9a-f]{6})$/i.exec(flags.get("background") ?? RECORDING_DEFAULTS.background);
  if (!color) throw new Error("--background is a colour, like #7895b9");
  const value = parseInt(color[1]!, 16);
  return [value >> 16, value >> 8 & 255, value & 255, 255];
}

/** The hidden window that draws the pictures; left open, so the next one is quick. */
async function openView(width: number, height: number): Promise<string> {
  const id = (await actors())?.desktopView;
  type Status = { details?: { running?: boolean; payloadHeld?: boolean; lastError?: string } };
  const up = (status: Status) => status.details?.running && status.details.payloadHeld;
  const status = await send<Status>("main", "DESKTOPVIEWSTATUS");
  if (id && up(status)) {
    await send(id, "STARTDESKTOPVIEW", { width, height });
    return id;
  }
  await send("main", "STARTDESKTOPVIEW", { hidden: true, width, height });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const now = await send<Status>("main", "DESKTOPVIEWSTATUS");
    if (up(now)) return (await actors())!.desktopView!;
    if (now.details?.lastError) throw new Error(`no view: ${now.details.lastError}`);
    await sleep(100);
  }
  throw new Error("the view did not open");
}

let saidWristHidden = false;

async function shoot(
  request: Pick<ShotRequest, "target" | "from">,
  [width, height]: [number, number],
  path: string,
): Promise<PNG> {
  const { camera, wristHidden } = await inScene<Aimed>("aim", {
    ...request,
    aspect: width / height,
    fovYDeg: positive("fov") ?? (request.from === "eye" ? 80 : 40),
    distance: positive("distance"),
    background: background(),
    user: !flags.has("no-user"),
    wrist: flags.has("wrist"),
  } satisfies ShotRequest);
  if (wristHidden && !saidWristHidden) console.log("wrist menu left out; --wrist shows it");
  saidWristHidden ||= wristHidden;
  try {
    const view = await openView(width, height);
    // The window takes a moment to change size.
    for (let tries = 0; tries < 20; tries++) {
      const result = await send<{ ok: boolean; error?: string }>(view, "REQUESTCAPTURE", {
        path,
        camera,
      });
      if (!result.ok) throw new Error(`no picture: ${result.error}`);
      const png = PNG.sync.read(Buffer.from(await Deno.readFile(path)));
      if (png.width === width && png.height === height) return png;
      await sleep(50);
    }
    throw new Error(`the view would not become ${width}x${height}`);
  } finally {
    await inScene("pictureTaken");
  }
}

async function picturePath(name: string): Promise<string> {
  const given = flags.get("path");
  const path = given ? join(given.startsWith("/") ? "" : Deno.cwd(), given) : join(
    dir,
    "shots",
    `${new Date().toISOString().slice(11, 23).replace(/[:.]/g, "")}-${name.replace(/[^\w-]+/g, "_")}.png`,
  );
  await Deno.mkdir(dirname(path), { recursive: true });
  return path;
}

async function shot(): Promise<void> {
  const target = words.join(" ") || "all";
  const from = flags.get("from") || "front";
  const path = await picturePath(`${target}-${from}`);
  await shoot({ target, from }, pair("size", [1280, 720]), path);
  console.log(path);
}

async function sheet(): Promise<void> {
  const from = flags.get("from");
  const target = (from ? words.shift() : words.join(" ")) || "all";
  const views = from ? [from, ...words] : SHEET_VIEWS;
  const [width, height] = pair("size", [640, 480]);
  const columns = Math.min(3, views.length);
  const rows = Math.ceil(views.length / columns);
  const out = new PNG({
    width: columns * (width + SHEET_GAP) - SHEET_GAP,
    height: rows * (height + SHEET_GAP) - SHEET_GAP,
  });
  out.data.fill(255);
  const path = await picturePath(`${target}-sheet`);
  for (const [index, view] of views.entries()) {
    const png = await shoot({ target, from: view }, [width, height], path);
    const x = (index % columns) * (width + SHEET_GAP);
    const y = Math.floor(index / columns) * (height + SHEET_GAP);
    PNG.bitblt(png, out, 0, 0, width, height, x, y);
  }
  await Deno.writeFile(path, PNG.sync.write(out));
  const lines = Array.from(
    { length: rows },
    (_, row) => views.slice(row * columns, (row + 1) * columns).join(" | "),
  );
  console.log(`${path}\n  ${lines.join("\n  ")}`);
}

async function step(scriptUrl: string, index: number): Promise<PlaytestStepResult> {
  const playtest = toFileUrl(join(root, "utils", "playtest.ts")).href;
  return await evaluate<PlaytestStepResult>(
    `const { runPlaytestStep } = await import(${JSON.stringify(playtest)});
     return await runPlaytestStep(host, ${JSON.stringify(scriptUrl)}, ${index});`,
    120_000,
  );
}

function report(result: PlaytestStepResult): boolean {
  console.log(`${result.ok ? "ok  " : "FAIL"} ${result.name} (${result.ms} ms)`);
  for (const note of result.notes) console.log(`  ${note}`);
  for (const failure of result.failures) console.log(`  ! ${failure}`);
  return result.ok;
}

async function runCode(): Promise<boolean> {
  const code = words.join(" ");
  if (!code) throw new Error("nothing to do; see `look help`");
  const path = join(dir, `do-${Date.now()}.ts`);
  const playtest = toFileUrl(join(root, "utils", "playtest.ts")).href;
  await Deno.writeTextFile(
    path,
    `import * as THREE from "three";
import * as playtest from ${JSON.stringify(playtest)};
const { WRIST_MAIN, WRIST_SETTINGS } = playtest;
export const steps = [{ name: "do", run: async (ctx) => {
  const { host, t, scene, nodeObject, textObject, clickObject, expect, note, sleep, frames, settle, waitFor, memo } = ctx;
  const value = await (async () => { ${code}
  })();
  if (value !== undefined) note(typeof value === "string" ? value : Deno.inspect(value, { depth: 4 }));
} }];
`,
  );
  try {
    return report(await step(toFileUrl(path).href, 0));
  } finally {
    await Deno.remove(path);
  }
}

async function play(): Promise<boolean> {
  const name = words[0];
  if (!name) throw new Error("which script? They are in tests/playtest/");
  const file = join(root, "tests", "playtest", `${name}.ts`);
  const version = (await Deno.stat(file)).mtime?.getTime() ?? 0;
  const url = `${toFileUrl(file).href}?v=${version}`;
  const names = await evaluate<string[]>(
    `return (await import(${JSON.stringify(url)})).steps.map((step) => step.name);`,
  );
  const until = flags.get("until");
  if (until && !names.includes(until)) throw new Error(`steps are ${names.join(", ")}`);
  let ok = true;
  for (const [index, stepName] of names.entries()) {
    ok = report(await step(url, index)) && ok;
    if (stepName === until) break;
  }
  return ok;
}

async function ffmpeg(args: string[]): Promise<void> {
  const { success, stderr } = await new Deno.Command("ffmpeg", {
    args: ["-v", "error", "-y", ...args],
    stdout: "null",
  }).output();
  if (!success) throw new Error(`ffmpeg failed: ${new TextDecoder().decode(stderr).trim()}`);
}

/** Films until no frame is missing, slower each time. */
async function shootFilm(): Promise<void> {
  slowness = positive("slow") ?? FILM_SLOWNESS;
  while (true) {
    const missed = await take();
    if (missed === 0) return;
    if (slowness >= MAX_FILM_SLOWNESS) {
      console.log(`  ${missed} frames were missed, even filming ${slowness} times slower`);
      return;
    }
    slowness = Math.min(MAX_FILM_SLOWNESS, slowness * 2);
    console.log(`  ${missed} frames were missed; again, ${slowness} times slower`);
  }
}

/** Films it once; answers how many frames are missing. */
async function take(): Promise<number> {
  const name = words[0];
  if (!name) throw new Error("which film? They are in films/");
  const file = join(root, "films", `${name}.ts`);
  await Deno.stat(file).catch(() => {
    throw new Error(`no ${relative(root, file)}`);
  });
  const given = flags.get("path");
  const path = given
    ? join(given.startsWith("/") ? "" : Deno.cwd(), given)
    : join(root, "_scratch", "look", "films", `${name}.mp4`);
  if (await running()) await stop();
  await start();
  try {
    const steps = join(dir, "film.ts");
    const url = toFileUrl(steps).href;
    const about = await evaluate<{ size?: [number, number]; background?: string }>(
      `const { default: film } = await import(${JSON.stringify(toFileUrl(file).href)});
       const { FILM_DEFAULTS } = await import(${
        JSON.stringify(toFileUrl(join(root, "utils", "look", "film.ts")).href)
      });
       return { ...FILM_DEFAULTS, size: film.size ?? FILM_DEFAULTS.size,
         background: film.background ?? FILM_DEFAULTS.background };`,
    );
    const act = async (index: number) => {
      if (!report(await step(url, index))) throw new Error("the film failed");
    };
    const [width, height] = pair("size", about.size!);
    const { fps } = recordingFlags(Deno.args);
    const recording = await startRecording(send, {
      path,
      width,
      height,
      fps,
      background: about.background,
      prepare: async (view) => {
        await Deno.writeTextFile(
          steps,
          `import film from ${JSON.stringify(toFileUrl(file).href)};
import { filmSteps } from ${
            JSON.stringify(toFileUrl(join(root, "utils", "look", "film.ts")).href)
          };
export const steps = filmSteps(film, ${JSON.stringify(view)});
`,
        );
        await act(0);
      },
    });
    let filmed;
    let stale = 0;
    try {
      await act(1);
      stale = await evaluate<number>(
        `return (await import(${
          JSON.stringify(toFileUrl(join(root, "utils", "look", "film.ts")).href)
        })).sceneFramesMissed(${fps});`,
      );
    } finally {
      filmed = await recording.stop();
    }
    const { columns, rows, width: cell } = FILM_SHEET;
    const sheet = path.replace(/\.mp4$/, "") + ".png";
    await ffmpeg([
      ...["-i", path, "-frames:v", "1", "-vf"],
      `fps=${columns * rows / filmed.seconds},scale=${cell}:-2,tile=${columns}x${rows}:padding=6`,
      sheet,
    ]);
    console.log(`${path} (${filmed.seconds.toFixed(1)} s)\n${sheet}`);
    return filmed.repeated + stale;
  } finally {
    await stop();
  }
}

async function list(): Promise<void> {
  const targets = await inScene<FoundTarget[]>("listTargets");
  const width = Math.max(...targets.map(({ name }) => name.length));
  for (const { name, at, size } of targets) {
    console.log(`${name.padEnd(width)}  at ${at.join(", ")}${size.length ? `  size ${size.join(" x ")}` : ""}`);
  }
  if (flags.has("texts")) {
    for (const text of await inScene<string[]>("listTexts")) console.log(`text:${text}`);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<boolean> {
  switch (command) {
    case "down":
      console.log(await stop() ? "stopped" : "not running");
      return true;
    case "status":
      console.log(
        await running() ? `running on :${port}; log ${relative(root, logPath)}` : "not running",
      );
      return true;
    case "film":
      await shootFilm();
      return true;
    case "up":
    case "shot":
    case "sheet":
    case "list":
    case "do":
    case "play":
      await ensure();
      if (command === "shot") await shot();
      if (command === "sheet") await sheet();
      if (command === "list") await list();
      if (command === "do") return await runCode();
      if (command === "play") return await play();
      return true;
    default:
      console.log(HELP);
      return command === "help";
  }
}

try {
  Deno.exit(await main() ? 0 : 1);
} catch (error) {
  console.error(messageOf(error));
  Deno.exit(1);
}
