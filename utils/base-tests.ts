/**
 * Runs the base tests (`tests/playtest/base.ts`) on a compiled PetPlay: does it start, stay up, and
 * let its user switch to another build, restart into it, and go back?
 *
 *     deno task base-tests dist/petplay [--result=dist] [--logs=<dir>] [--beside=<dir>]
 *     deno task base-tests                    # this checkout; without installing and restarting
 *
 * CI runs it on each program before publishing it. With `--result`, a program that passes gets
 * `<dir>/base-tests-<target>.json`, which `utils/publish-branch-build.ts` turns into the mark that
 * the update channel picker asks for (classes/branchBuild.ts). `--beside` puts a folder's files next
 * to the program (software OpenGL, on Windows), `--logs` keeps the output of a failed run, `--keep`
 * the scratch folder, and `--port` sets the control port.
 *
 * The program runs as a copy in a scratch folder with settings, state and caches of its own, without
 * a headset (`--novr`), and gets its releases from a stand-in for GitHub here (`PETPLAY_GITHUB_API`),
 * where the build to switch to is the program itself.
 */
import { createHash } from "node:crypto";
import { dirname, fromFileUrl, join, resolve } from "@std/path";
import {
  BASE_TESTS_VERSION,
  type BaseTestsResult,
  formatBuildMetadata,
} from "../classes/branchBuild.ts";
import type { PlaytestStepResult } from "./playtest.ts";

const START_MS = 90_000;
const STEP_MS = 300_000;
/** It must still run this long after the last step. */
const STAY_UP_MS = 10_000;
const REPO = "example/petplay";

const flags = new Map(
  Deno.args.filter((arg) => arg.startsWith("--")).map((arg) => {
    const [name, value = ""] = arg.slice(2).split("=");
    return [name!, value];
  }),
);
const program = Deno.args.find((arg) => !arg.startsWith("--"));
const root = join(dirname(fromFileUrl(import.meta.url)), "..");
const windows = Deno.build.os === "windows";
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  using file = await Deno.open(path);
  for await (const bytes of file.readable) hash.update(bytes);
  return hash.digest("hex");
}

function freePort(): number {
  using listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  return listener.addr.port;
}

/** GitHub with a stable release, a tested and an untested branch, all of them `binary`. */
function serveGitHub(binary: string | null, sum: string) {
  const name = windows
    ? "petplay.exe"
    : Deno.build.arch === "aarch64"
    ? "petplay-aarch64"
    : "petplay";
  const size = binary ? Deno.statSync(binary).size : 1;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    async (request) => {
      const url = new URL(request.url);
      const asset = (file: string, bytes: number) => ({
        name: file,
        size: bytes,
        browser_download_url: `${url.origin}/download/${file}`,
      });
      const release = (tag: string, branch?: string, tested = false) => ({
        tag_name: tag,
        html_url: `${url.origin}/${tag}`,
        published_at: new Date().toISOString(),
        prerelease: branch != null,
        body: branch
          ? formatBuildMetadata({
            branch,
            commit: "ba5e".repeat(10),
            version: `v0.0.0-1-gba5eba5`,
            ...(tested
              ? { base: { version: BASE_TESTS_VERSION, targets: [Deno.build.target] } }
              : {}),
          })
          : "",
        assets: [asset(name, size), asset("SHA256SUMS", 1)],
      });
      switch (url.pathname) {
        case `/repos/${REPO}/releases/latest`:
          return Response.json(release("v0.0.0"));
        case `/repos/${REPO}/forks`:
          return Response.json([]);
        case `/repos/${REPO}/releases`:
          return Response.json([
            release("build-untested", "untested-branch"),
            release("build-base-test", "base-test", true),
          ]);
        case "/download/SHA256SUMS":
          return new Response(`${sum}  ${name}\n`);
        case `/download/${name}`:
          if (!binary) break;
          return new Response((await Deno.open(binary)).readable, {
            headers: { "content-length": String(size) },
          });
      }
      return new Response("not found", { status: 404 });
    },
  );
  return { origin: `http://127.0.0.1:${server.addr.port}`, stop: () => server.shutdown() };
}

class Failed extends Error {}

/** The program under test and its control port. */
class Running {
  #child: Deno.ChildProcess;
  #log: Deno.FsFile;
  #output: Promise<unknown>;
  status: Deno.CommandStatus | null = null;

  constructor(readonly work: string, readonly port: number, copy: string | null, api: string) {
    const env = Deno.env.toObject();
    // Not the PetPlay whose terminal this may be.
    for (const name of Object.keys(env)) if (/^(PETPLAY_|STEAMVR_)/.test(name)) delete env[name];
    for (const name of ["NODE_ENV", "DENO_CONDITIONS", "GITHUB_TOKEN"]) delete env[name];
    const dir = (name: string) => join(work, name);
    this.#log = Deno.openSync(join(work, "output.log"), { create: true, append: true });
    this.#child = new Deno.Command(copy ?? Deno.execPath(), {
      args: [
        ...(copy ? [] : [
          "run",
          "-A",
          "--unstable-webgpu",
          "--env-file",
          "--no-check",
          "petplay/petplay.ts",
          "dev",
        ]),
        ...["--novr", "--agent-repl", `--agent-repl-port=${port}`, "--no-terminal"],
        "--webxr-polyfill-hz=120",
      ],
      cwd: copy ? work : root,
      clearEnv: true,
      env: {
        ...env,
        PETPLAY_GITHUB_API: api,
        PETPLAY_UPDATE_REPO: REPO,
        PETPLAY_SETTINGS_PATH: dir("settings.json"),
        PETPLAY_SPATIAL_LAYOUT_PATH: dir("layout.json"),
        PETPLAY_VRC_TRUST_PATH: dir("vrc-trust.json"),
        // It must not meet anyone, be heard, or press the desktop's media keys.
        PETPLAY_STAGEFORGE_NETWORKING: "0",
        PETPLAY_MOD_DISCOVERY: "0",
        PETPLAY_SOUND: "0",
        ...(windows ? { APPDATA: dir("roaming"), LOCALAPPDATA: dir("local") } : {
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null",
          XDG_CONFIG_HOME: dir("config"),
          XDG_STATE_HOME: dir("state"),
          XDG_DATA_HOME: dir("data"),
          XDG_CACHE_HOME: dir("cache"),
        }),
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    this.#child.status.then((status) => this.status = status);
    this.#output = Promise.all([this.#child.stdout, this.#child.stderr].map(async (stream) => {
      for await (const bytes of stream) await this.#log.write(bytes);
    })).catch(() => {});
  }

  async eval(code: string, timeoutMs: number): Promise<void> {
    const response = await fetch(`http://127.0.0.1:${this.port}/eval`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "webxr", code, timeoutMs }),
      signal: AbortSignal.timeout(timeoutMs + 5_000),
    });
    const body = await response.json() as { result?: { ok: boolean; error?: string } };
    if (body.result?.ok !== true) throw new Error(body.result?.error ?? JSON.stringify(body));
  }

  /** The id of its scene actor, which another start has another of; null while it does not answer. */
  async scene(): Promise<string | null> {
    try {
      const response = await fetch(`http://127.0.0.1:${this.port}/registry`, {
        signal: AbortSignal.timeout(5_000),
      });
      return (await response.json() as { actors?: { webxr?: string } }).actors?.webxr ?? null;
    } catch {
      return null;
    }
  }

  /** Waits for a scene other than `before` with the wrist menu and the mods in it. */
  async started(before: string | null): Promise<string> {
    const deadline = Date.now() + START_MS;
    let last = "it does not answer";
    while (Date.now() < deadline) {
      if (this.status) throw new Failed(`PetPlay exited with code ${this.status.code}`);
      const scene = await this.scene();
      if (scene != null && scene !== before) {
        try {
          await this.eval(
            `let menu = false;
             host.rootStore.getState().scene.traverse((o) => {
               if (o.userData?.wristMenuActor !== undefined) menu = true;
             });
             if (!menu) throw new Error("there is no wrist menu");
             const mods = await import(new URL("../classes/mods/modStates.ts", moduleUrl).href);
             if (!mods.modsStarted()) throw new Error("the mods are still starting");`,
            5_000,
          );
          return scene;
        } catch (error) {
          last = messageOf(error).split("\n")[0]!;
        }
      }
      await sleep(500);
    }
    throw new Failed(`PetPlay did not start within ${START_MS / 1000} s: ${last}`);
  }

  async kill(): Promise<void> {
    if (!this.status) {
      // The program's own child too: a release runs under a parent that keeps its log.
      if (windows) {
        await new Deno.Command("taskkill", { args: ["/PID", `${this.#child.pid}`, "/T", "/F"] })
          .output();
      } else this.#child.kill("SIGTERM");
    }
    const killed = setTimeout(() => this.#child.kill("SIGKILL"), 20_000);
    await this.#child.status;
    clearTimeout(killed);
    await Promise.race([this.#output, sleep(3_000)]);
    this.#log.close();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type StepInfo = { name: string; compiled: boolean; restarts: boolean };

async function run(running: Running, compiled: boolean): Promise<string[]> {
  const passed: string[] = [];
  const pass = (name: string, started: number, notes: readonly string[] = []) => {
    passed.push(name);
    console.log(`  ok   ${name} (${((performance.now() - started) / 1000).toFixed(1)} s)`);
    for (const note of notes) console.log(`         ${note}`);
  };
  let started = performance.now();
  let scene = await running.started(null);
  pass("started", started);

  // The copy of the tests that is in the program, which its Settings are tested with.
  const module = `new URL("../tests/playtest/base.ts", moduleUrl).href`;
  const resultPath = join(running.work, "step.json");
  const write = (value: string) =>
    `await Deno.writeTextFile(${JSON.stringify(resultPath)}, JSON.stringify(${value}));`;
  await running.eval(
    `const { steps } = await import(${module});
     ${
      write("steps.map((s) => ({ name: s.name, compiled: !!s.compiled, restarts: !!s.restarts }))")
    }`,
    30_000,
  );
  const steps = JSON.parse(await Deno.readTextFile(resultPath)) as StepInfo[];
  if (steps.length === 0) throw new Failed("the program has no base tests in it");

  for (const [index, step] of steps.entries()) {
    if (step.compiled && !compiled) continue;
    started = performance.now();
    await Deno.remove(resultPath).catch(() => {});
    try {
      await running.eval(
        `const p = await import(new URL("../utils/playtest.ts", moduleUrl).href);
         const result = await p.runPlaytestStep(host, ${module}, ${index});
         ${write("result")}`,
        STEP_MS,
      );
    } catch (error) {
      // One that restarts PetPlay may not live to answer.
      if (!step.restarts) throw new Failed(`${step.name}: ${messageOf(error)}`);
    }
    const result = await Deno.readTextFile(resultPath).then(JSON.parse, () => null) as
      | PlaytestStepResult
      | null;
    if (result?.ok === false) throw new Failed(`${step.name}: ${result.failures.join("; ")}`);
    if (step.restarts) scene = await running.started(scene);
    else if (result == null) throw new Failed(`${step.name}: no result`);
    // PetPlay starts itself again after a crash, which would otherwise pass for having stayed up.
    if (await running.scene() !== scene) throw new Failed(`${step.name}: PetPlay went down`);
    pass(step.name, started, result?.notes);
  }

  started = performance.now();
  while (performance.now() - started < STAY_UP_MS) {
    await sleep(1_000);
    if (running.status || await running.scene() !== scene) {
      throw new Failed("PetPlay did not stay up");
    }
  }
  pass("stayed-up", started);

  started = performance.now();
  await running.eval(
    `const exit = await import(new URL("../classes/processExitRequest.ts", moduleUrl).href);
     exit.requestProcessExit("base tests");`,
    10_000,
  ).catch(() => {});
  while (!running.status && performance.now() - started < 30_000) await sleep(200);
  if (!running.status) throw new Failed("PetPlay did not quit");
  if (!running.status.success) throw new Failed(`PetPlay quit with code ${running.status.code}`);
  pass("quit", started);
  return passed;
}

const work = await Deno.makeTempDir({ prefix: "petplay-base-tests-" });
let github: ReturnType<typeof serveGitHub> | null = null;
let running: Running | null = null;
let ok = false;
try {
  let copy: string | null = null;
  let sum = "";
  if (program) {
    copy = join(work, windows ? "petplay.exe" : "petplay");
    await Deno.copyFile(resolve(program), copy);
    if (!windows) await Deno.chmod(copy, 0o755);
    sum = await sha256(copy);
    const beside = flags.get("beside");
    for (const file of beside ? Deno.readDirSync(beside) : []) {
      if (file.isFile) await Deno.copyFile(join(beside!, file.name), join(work, file.name));
    }
  }
  console.log(`base tests ${BASE_TESTS_VERSION}: ${program ?? "this checkout"}`);
  github = serveGitHub(program ? resolve(program) : null, sum);
  running = new Running(work, Number(flags.get("port") || freePort()), copy, github.origin);
  const passed = await run(running, program != null);
  ok = true;
  if (program) {
    const result: BaseTestsResult = {
      version: BASE_TESTS_VERSION,
      target: Deno.build.target,
      sha256: sum,
      passed,
    };
    if (flags.has("result")) {
      const path = join(flags.get("result")!, `base-tests-${result.target}.json`);
      await Deno.writeTextFile(path, JSON.stringify(result) + "\n");
      console.log(`PASS -> ${path}`);
    } else console.log("PASS");
  } else console.log("PASS, without installing and restarting: that takes a compiled program");
} catch (error) {
  console.error(`FAIL ${error instanceof Failed ? error.message : error}`);
} finally {
  await running?.kill();
  await github?.stop();
  const kept = flags.get("logs");
  if (!ok && kept) {
    await Deno.mkdir(kept, { recursive: true });
    await Deno.copyFile(join(work, "output.log"), join(kept, "output.log"));
  }
  if (flags.has("keep")) console.log(`kept ${work}`);
  else await Deno.remove(work, { recursive: true }).catch(() => {});
}
Deno.exit(ok ? 0 : 1);
