/**
 * Development launcher that mirrors all PetPlay output to a persistent log.
 * Keeping this outside the application process preserves the final output when
 * a native FFI crash terminates PetPlay before it can run cleanup handlers.
 */

import { join } from "@std/path";
import { logLineStamper } from "../classes/logLineStamp.ts";
import { LOG_JSONL_PATH_ENV } from "../classes/logging.ts";
import { RESTART_EXIT_CODE } from "../classes/processExitRequest.ts";

const logDirectory = join(Deno.cwd(), "logs");
await Deno.mkdir(logDirectory, { recursive: true });

const startedAt = new Date();
const stamp = startedAt.toISOString().replaceAll(":", "-").replace(".", "-");
const logPath = join(logDirectory, `petplay-${stamp}.log`);
const jsonlPath = join(logDirectory, `petplay-${stamp}.jsonl`);
const logFile = await Deno.open(logPath, { createNew: true, write: true });
const encoder = new TextEncoder();

// Keep a `logs/current.jsonl` symlink pointing at the active run's structured log on POSIX.
if (Deno.build.os !== "windows") {
  const currentLink = join(logDirectory, "current.jsonl");
  try {
    Deno.removeSync(currentLink);
  } catch {
    // May not exist yet.
  }
  try {
    Deno.symlinkSync(jsonlPath, currentLink);
  } catch {
    // Best effort.
  }
}

let pendingLogWrite = Promise.resolve();
function appendToLog(chunk: Uint8Array): Promise<void> {
  const copy = chunk.slice();
  pendingLogWrite = pendingLogWrite.then(async () => {
    let written = 0;
    while (written < copy.length) {
      written += await logFile.write(copy.subarray(written));
    }
    await logFile.syncData();
  });
  return pendingLogWrite;
}

async function mirror(
  source: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
): Promise<void> {
  const reader = source.getReader();
  const writer = destination.getWriter();
  const stamp = logLineStamper();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      await Promise.all([writer.write(value), appendToLog(stamp(value))]);
    }
  } finally {
    reader.releaseLock();
    writer.releaseLock();
  }
}

const header = encoder.encode(
  `[petplay launcher] started=${startedAt.toISOString()} pid=${Deno.pid} log=${logPath}\n`,
);
await Promise.all([Deno.stdout.write(header), appendToLog(header)]);

const petplayArgs = [
  "run",
  "-A",
  "--unstable-webgpu",
  "--env-file",
  "--no-check",
  "petplay/petplay.ts",
  "dev",
  ...Deno.args,
];
let currentChild: Deno.ChildProcess | null = null;
let forwardedSignal = false;
const installedSignals: Array<[Deno.Signal, () => void]> = [];
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  try {
    const handler = () => {
      if (forwardedSignal) return;
      forwardedSignal = true;
      const message = encoder.encode(
        `[petplay launcher] forwarding ${signal} for clean shutdown\n`,
      );
      void Promise.all([Deno.stdout.write(message), appendToLog(logLineStamper()(message))]);
      try {
        currentChild?.kill(signal);
      } catch {
        // The child may have completed between signal delivery and forwarding.
      }
    };
    Deno.addSignalListener(signal, handler);
    installedSignals.push([signal, handler]);
  } catch {
    // Some signals are unavailable on Windows.
  }
}

/**
 * Fill in missing Linux desktop display env vars (`DISPLAY`, `XAUTHORITY`, etc.)
 * from `systemctl --user show-environment` so `deno task dev` works from SSH,
 * tmux, or background terminals without GLFW failing to open X11.
 */
function resolveLinuxDisplayEnv(): Record<string, string> {
  if (Deno.build.os !== "linux") return {};
  const keys = [
    "DISPLAY",
    "XAUTHORITY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
  ] as const;
  const hasValidXauth = (() => {
    const p = Deno.env.get("XAUTHORITY");
    if (!p) return false;
    try {
      Deno.statSync(p);
      return true;
    } catch {
      return false;
    }
  })();
  if (Deno.env.get("DISPLAY") && hasValidXauth) return {};
  const extra: Record<string, string> = {};
  try {
    const out = new Deno.Command("systemctl", {
      args: ["--user", "show-environment"],
      stdout: "piped",
      stderr: "null",
    }).outputSync();
    if (out.success) {
      const text = new TextDecoder().decode(out.stdout);
      const fromSystemd = new Map<string, string>();
      for (const line of text.split(/\r?\n/)) {
        const eq = line.indexOf("=");
        if (eq > 0) fromSystemd.set(line.slice(0, eq), line.slice(eq + 1));
      }
      for (const k of keys) {
        const cur = Deno.env.get(k);
        const need = k === "XAUTHORITY" ? !hasValidXauth : !cur;
        const val = fromSystemd.get(k);
        if (need && val) extra[k] = val;
      }
    }
  } catch {
    // Not running under systemd user session; best effort only.
  }
  if (!Deno.env.get("DISPLAY") && !extra.DISPLAY) {
    try {
      Deno.statSync("/tmp/.X11-unix/X0");
      extra.DISPLAY = ":0";
    } catch {
      // No local X0 socket.
    }
  }
  return extra;
}

const displayEnv = resolveLinuxDisplayEnv();
if (Object.keys(displayEnv).length > 0) {
  const note = encoder.encode(
    `[petplay launcher] inherited Linux display env: ${Object.keys(displayEnv).join(", ")}\n`,
  );
  await Promise.all([Deno.stdout.write(note), appendToLog(note)]);
}

let status: Deno.CommandStatus;
while (true) {
  // Put PetPlay in a separate Linux process group. The terminal can then signal
  // this launcher alone; we forward one signal to PetPlay and wait for its
  // cooperative actor teardown instead of both processes receiving Ctrl-C.
  const child = new Deno.Command(Deno.build.os === "linux" ? "setsid" : Deno.execPath(), {
    args: Deno.build.os === "linux" ? [Deno.execPath(), ...petplayArgs] : petplayArgs,
    cwd: Deno.cwd(),
    env: {
      ...displayEnv,
      [LOG_JSONL_PATH_ENV]: jsonlPath,
      PETPLAY_LOG_PARENT_PID: String(Deno.pid),
    },
    stdin: "inherit",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  currentChild = child;

  const stdoutMirror = mirror(child.stdout, Deno.stdout.writable);
  const stderrMirror = mirror(child.stderr, Deno.stderr.writable);
  status = await child.status;
  currentChild = null;
  // PetPlay's grandchildren (the capture helper, the display overlay host child)
  // inherit its stdout/stderr, so the pipes can stay open after PetPlay itself is
  // gone. Give the mirrors a bounded drain instead of waiting on EOF forever —
  // the launcher must exit when its child does.
  await Promise.race([
    Promise.all([stdoutMirror, stderrMirror]),
    new Promise((resolve) => setTimeout(resolve, 2_000)),
  ]);

  if (status.code !== RESTART_EXIT_CODE || forwardedSignal) break;
  const restartLine = encoder.encode(
    `[petplay launcher] restarting PetPlay (${new Date().toISOString()})\n`,
  );
  await Promise.all([Deno.stdout.write(restartLine), appendToLog(restartLine)]);
}

for (const [signal, handler] of installedSignals) Deno.removeSignalListener(signal, handler);

const footer = encoder.encode(
  `[petplay launcher] exited=${new Date().toISOString()} code=${status.code} signal=${
    status.signal ?? "none"
  }\n`,
);
await Promise.all([Deno.stdout.write(footer), appendToLog(footer)]);
await pendingLogWrite;
logFile.close();
Deno.exit(status.code);
