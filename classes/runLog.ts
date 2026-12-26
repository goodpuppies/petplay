/**
 * Per-run diagnostic log for the compiled release, the binary testers run on hardware we do not
 * have. The process a user starts becomes a thin logging parent: it runs PetPlay as its child,
 * mirrors all output (every worker and child process inherits the child's stdout/stderr) to the
 * terminal and to `logs/current.log` in the state directory (classes/appPaths.ts; earlier runs are
 * kept as `petplay-<start time>.log`, `--logs` prints where), and adds what a bug report
 * needs: the system, session and portal environment up front, CPU per PetPlay process and thermal
 * zone temperatures every 30 s, and how PetPlay exited (a native crash included).
 *
 * The parent stays in the terminal's process group, so Ctrl-C reaches PetPlay directly; it forwards
 * only SIGTERM, which is sent to it alone. PetPlay exits when its parent disappears
 * ([watchLogParent]), so killing the parent never leaves PetPlay running. Checkouts get the same
 * mirroring from `utils/dev-runner.ts`; `--no-log-file` turns this off.
 */
import { logLineStamper } from "./logLineStamp.ts";
import {
  type JsonlLogEntry,
  LOG_JSONL_ENABLED_ENV,
  LOG_JSONL_PATH_ENV,
  LOG_REDACT_ENV,
  type LogLevel,
} from "./logging.ts";
import { logLineRedactor, redactText } from "./logRedaction.ts";
import { join } from "@std/path";
import { configDir, logsDir } from "./appPaths.ts";
import { describeBuild } from "./buildInfo.ts";
import { restartOnItsOwn, startedBySteamVr } from "./windowsOwnConsole.ts";
import { RESTART_EXIT_CODE } from "./processExitRequest.ts";

const CHILD_ENV = "PETPLAY_LOG_PARENT_PID";
const KEEP_LOGS = 10;
const HEALTH_INTERVAL_MS = 30_000;
const FRAME_CPU_GUARD_ENV = "PETPLAY_FRAME_CPU_GUARD";
const FRAME_SINGLE_PROCESS_CORES = 0.90;
const FRAME_TOTAL_CORES = 2.0;
const FRAME_STRIKES_TO_KILL = 2;

export type HealthProcessSample = { pid: number; role: string; cores: number };

export type HealthSample = {
  line: string;
  totalCores: number;
  maxProcess: HealthProcessSample | null;
  pids: number[];
};

/**
 * True on Steam Frame (Linux ARM64 running SteamOS/Holo), unless opted out via `--frame-unsafe`
 * or `PETPLAY_FRAME_CPU_GUARD=0`. `PETPLAY_FRAME_CPU_GUARD=1` forces it on for testing.
 */
export function isSteamFrameHost(options?: {
  os?: string;
  arch?: string;
  osRelease?: string | null;
  args?: readonly string[];
  envOverride?: string | undefined;
}): boolean {
  const args = options?.args ?? Deno.args;
  if (args.includes("--frame-unsafe")) return false;
  const override = options && "envOverride" in options
    ? options.envOverride
    : Deno.env.get(FRAME_CPU_GUARD_ENV);
  if (override === "1") return true;
  if (override === "0") return false;
  const os = options?.os ?? Deno.build.os;
  const arch = options?.arch ?? Deno.build.arch;
  if (os !== "linux" || arch !== "aarch64") return false;
  const osRelease = options && "osRelease" in options ? options.osRelease : read("/etc/os-release");
  return /\b(steamos|holo)\b/i.test(osRelease ?? "");
}

/**
 * Sustained-CPU watchdog for Steam Frame: if any PetPlay process pegs a full CPU core
 * (`>= 0.90` cores) or total PetPlay CPU reaches `>= 2.0` cores for two consecutive health
 * intervals (60 s), returns a reason message so the logging parent kills the process tree
 * instead of letting a hung worker overheat the headset or drain the battery.
 */
export function createFrameCpuGuard(options?: {
  singleProcessCores?: number;
  totalCores?: number;
  strikesToKill?: number;
  intervalMs?: number;
}): (sample: Pick<HealthSample, "totalCores" | "maxProcess">) => string | null {
  const singleLimit = options?.singleProcessCores ?? FRAME_SINGLE_PROCESS_CORES;
  const totalLimit = options?.totalCores ?? FRAME_TOTAL_CORES;
  const strikesToKill = options?.strikesToKill ?? FRAME_STRIKES_TO_KILL;
  const intervalSeconds = Math.round((options?.intervalMs ?? HEALTH_INTERVAL_MS) / 1000);
  let strikes = 0;
  return (sample) => {
    const peggedProc = sample.maxProcess && sample.maxProcess.cores >= singleLimit
      ? sample.maxProcess
      : null;
    const overloaded = peggedProc != null || sample.totalCores >= totalLimit;
    if (!overloaded) {
      strikes = 0;
      return null;
    }
    strikes++;
    if (strikes < strikesToKill) return null;
    const durationSeconds = strikes * intervalSeconds;
    const detail = peggedProc
      ? `${peggedProc.role} pegged ${peggedProc.cores.toFixed(2)} cores (total ${
        sample.totalCores.toFixed(2)
      } cores)`
      : `total CPU pegged ${sample.totalCores.toFixed(2)} cores`;
    return `[petplay] Steam Frame CPU overload guard: ${detail} for ${durationSeconds}s; ` +
      `exiting to prevent system overload, overheating, and battery drain (pass --frame-unsafe to disable).\n`;
  };
}

/** The compiled binary starting normally, not already under a logging parent. */
export function shouldRunLogParent(args: readonly string[]): boolean {
  return Deno.build.standalone && Deno.env.get(CHILD_ENV) == null &&
    !args.includes("--no-log-file");
}

function logDirectory(): string {
  return logsDir();
}

const CURRENT_LOG = "current.log";
const CURRENT_JSONL = "current.jsonl";

function stampOf(time: Date): string {
  return time.toISOString().replaceAll(":", "-").replace(".", "-");
}

function archiveSiblingJsonl(directory: string, stamp: string): void {
  const currentJsonl = join(directory, CURRENT_JSONL);
  try {
    Deno.statSync(currentJsonl);
  } catch {
    return;
  }
  try {
    Deno.renameSync(currentJsonl, join(directory, `petplay-${stamp}.jsonl`));
  } catch {
    // Best effort; another process may still hold the file on Windows.
  }
}

/**
 * The running (or last) PetPlay logs to `current.log`. Before a new run takes it, the previous one
 * is renamed to `petplay-<its start time>.log`. If it cannot be (another PetPlay is still writing
 * it, on Windows), this run gets a timestamped name instead.
 * @returns the path this run logs to.
 */
export function archiveCurrentLog(directory: string): string {
  const current = join(directory, CURRENT_LOG);
  let previous: Deno.FileInfo;
  try {
    previous = Deno.statSync(current);
  } catch {
    archiveSiblingJsonl(directory, stampOf(new Date()));
    return current;
  }
  const started = read(current)?.match(/^started (\S+)$/m)?.[1];
  const time = started != null && !Number.isNaN(Date.parse(started))
    ? new Date(started)
    : previous.mtime ?? new Date();
  const stamp = stampOf(time);
  try {
    Deno.renameSync(current, join(directory, `petplay-${stamp}.log`));
    archiveSiblingJsonl(directory, stamp);
    return current;
  } catch {
    return join(directory, `petplay-${stampOf(new Date())}.log`);
  }
}

function pruneLogs(directory: string): void {
  try {
    const entries = [...Deno.readDirSync(directory)].filter((entry) => entry.isFile);
    for (const pattern of [/^petplay-.*\.log$/, /^petplay-.*\.jsonl$/]) {
      const logs = entries
        .filter((entry) => pattern.test(entry.name))
        .map((entry) => entry.name).sort();
      for (const name of logs.slice(0, Math.max(0, logs.length - KEEP_LOGS + 1))) {
        Deno.removeSync(join(directory, name));
      }
    }
  } catch {
    // Old logs are a convenience; never fail a start over them.
  }
}

function read(path: string): string | null {
  try {
    return Deno.readTextFileSync(path);
  } catch {
    return null;
  }
}

type ProcessInfo = {
  pid: number;
  ppid: number;
  comm: string;
  cmd: string;
  ticks: number;
  rssKb: number;
};

function processes(): ProcessInfo[] {
  if (Deno.build.os !== "linux") return [];
  const out: ProcessInfo[] = [];
  for (const entry of Deno.readDirSync("/proc")) {
    if (!/^\d+$/.test(entry.name)) continue;
    const stat = read(`/proc/${entry.name}/stat`);
    if (stat == null) continue;
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    const cmd = (read(`/proc/${entry.name}/cmdline`) ?? "").replaceAll("\0", " ").trim();
    out.push({
      pid: Number(entry.name),
      ppid: Number(fields[1]),
      comm: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")),
      cmd,
      ticks: Number(fields[11]) + Number(fields[12]),
      rssKb: Number(fields[21]) * 4,
    });
  }
  return out;
}

/** What a PetPlay process is: the dispatched module's file name, or its executable. */
function role(info: ProcessInfo): string {
  const module = info.cmd.match(/--petplay-run-module=\S*\/([^/\s]+?)\.tsx?\b/)?.[1];
  if (module === "WebSocketWorkerHost") {
    return info.cmd.match(/--script=\S*\/([^/\s]+?)\.tsx?\b/)?.[1] ?? module;
  }
  return module ?? info.comm;
}

const SESSION_ENV = [
  "XDG_CURRENT_DESKTOP",
  "XDG_SESSION_DESKTOP",
  "XDG_SESSION_TYPE",
  "DESKTOP_SESSION",
  "WAYLAND_DISPLAY",
  "DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "XDG_DESKTOP_PORTAL_DIR",
  "GAMESCOPE_WAYLAND_DISPLAY",
  "SteamAppId",
  "SteamGameId",
  "STEAM_COMPAT_APP_ID",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "NODE_ENV",
  "DENO_CONDITIONS",
  "VR_OVERRIDE",
  "VR_CONFIG_PATH",
  "VR_PATHREG_OVERRIDE",
];
const SESSION_PROCESSES =
  /xdg-desktop-portal|kwin|plasmashell|gamescope|vrserver|vrcompositor|vrmonitor|^steam$|steamwebhelper|pipewire|wireplumber/;

function header(logPath: string): string {
  const lines = [`[petplay log] ${logPath}`, `started ${new Date().toISOString()}`];
  lines.push(`build ${describeBuild()}`);
  lines.push(`exe ${Deno.execPath()} args ${JSON.stringify(Deno.args)} cwd ${Deno.cwd()}`);
  const osRelease = read("/etc/os-release");
  const pretty = osRelease?.match(/^PRETTY_NAME="?([^"\n]*)/m)?.[1];
  const version = osRelease?.match(/^VERSION_ID="?([^"\n]*)/m)?.[1];
  lines.push(
    `os ${pretty ?? Deno.build.os} ${
      version ?? ""
    } kernel ${Deno.osRelease()} arch ${Deno.build.arch} deno ${Deno.version.deno}`,
  );
  const cpu = read("/proc/cpuinfo");
  const model = cpu?.match(/^(model name|Hardware|Processor)\s*:\s*(.+)$/m)?.[2];
  const memory = (() => {
    try {
      return `${Math.round(Deno.systemMemoryInfo().total / 2 ** 30)} GiB`;
    } catch {
      return "?";
    }
  })();
  lines.push(`cpu ${model ?? "?"} cores ${navigator.hardwareConcurrency} memory ${memory}`);
  for (const name of SESSION_ENV) {
    const value = Deno.env.get(name);
    if (value != null) lines.push(`env ${name}=${value}`);
  }
  for (const info of processes()) {
    if (SESSION_PROCESSES.test(info.comm)) {
      lines.push(`process ${info.pid} ${info.comm}: ${info.cmd.slice(0, 160)}`);
    }
  }
  for (const dir of [Deno.env.get("XDG_DESKTOP_PORTAL_DIR"), "/usr/share/xdg-desktop-portal"]) {
    if (!dir) continue;
    try {
      const configs = [...Deno.readDirSync(dir)].map((entry) => entry.name).sort();
      lines.push(`portal dir ${dir}: ${configs.join(" ")}`);
      for (const name of configs.filter((n) => n.endsWith(".conf"))) {
        const text = read(join(dir, name))?.replace(/\s+/g, " ").trim();
        if (text) lines.push(`portal ${name}: ${text.slice(0, 300)}`);
      }
    } catch {
      // Not every system has both.
    }
  }
  const token = read(join(configDir(), "screencast-restore-token"));
  lines.push(`capture restore token ${token == null ? "none" : "present"}`);
  return lines.join("\n") + "\n";
}

function thermal(): string {
  if (Deno.build.os !== "linux") return "";
  const zones: string[] = [];
  try {
    for (const entry of Deno.readDirSync("/sys/class/thermal")) {
      if (!entry.name.startsWith("thermal_zone")) continue;
      const temp = Number(read(`/sys/class/thermal/${entry.name}/temp`));
      const type = read(`/sys/class/thermal/${entry.name}/type`)?.trim() ?? entry.name;
      if (Number.isFinite(temp) && temp > 0) zones.push(`${type}=${(temp / 1000).toFixed(0)}C`);
    }
  } catch {
    // No thermal sysfs.
  }
  return zones.sort().join(" ");
}

/** One line per interval: CPU cores used per PetPlay process, total RSS and temperatures. */
function healthSampler(root: number): () => HealthSample {
  let last = new Map<number, number>();
  let lastAt = performance.now();
  const ticksPerSecond = 100;
  return () => {
    const all = processes();
    const tree = new Set([root]);
    for (let grew = true; grew;) {
      grew = false;
      for (const info of all) {
        if (!tree.has(info.pid) && tree.has(info.ppid)) {
          tree.add(info.pid);
          grew = true;
        }
      }
    }
    const now = performance.now();
    const seconds = (now - lastAt) / 1000;
    const next = new Map<number, number>();
    const parts: string[] = [];
    let total = 0;
    let rss = 0;
    let maxProcess: HealthProcessSample | null = null;
    for (const info of all) {
      if (!tree.has(info.pid)) continue;
      next.set(info.pid, info.ticks);
      rss += info.rssKb;
      const previous = last.get(info.pid);
      if (previous == null || seconds <= 0) continue;
      const cores = (info.ticks - previous) / ticksPerSecond / seconds;
      total += cores;
      const procRole = role(info);
      if (cores >= 0.05) parts.push(`${procRole}:${cores.toFixed(2)}`);
      if (maxProcess == null || cores > maxProcess.cores) {
        maxProcess = { pid: info.pid, role: procRole, cores };
      }
    }
    last = next;
    lastAt = now;
    return {
      line: `[petplay health] cpu ${total.toFixed(2)} cores (${parts.join(" ")}) rss ${
        Math.round(rss / 1024)
      } MiB procs ${tree.size} ${thermal()}\n`,
      totalCores: total,
      maxProcess,
      pids: [...tree],
    };
  };
}

function signalProcessTree(pids: readonly number[], signal: Deno.Signal): void {
  for (const pid of pids) {
    try {
      Deno.kill(pid, signal);
    } catch {
      // Already exited or permission denied.
    }
  }
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;
/** Matches lines already emitted by LogTape's console sink (`INF [petplay.main] ...`). */
const LOGTAPE_CONSOLE_LINE_RE = /^(?:TRC|DBG|INF|NTC|WRN|ERR|FTL)\s+\[[^\]]+\]\s/;

/** Infer a structured level for a raw stdout/stderr line mirrored into `current.jsonl`. */
export function inferStdioLogLevel(line: string, stream: "stdout" | "stderr"): LogLevel {
  if (stream === "stderr") return "error";
  if (/^(?:ERROR|FATAL|ERR)\b|\[R3F\] Error\b|Uncaught\b/i.test(line)) return "error";
  if (/^(?:WARNING|WARN|WRN)\b/i.test(line)) return "warning";
  return "info";
}

/**
 * Formats a non-LogTape line (console.log/warn/error, native stdout/stderr, or runLog lifecycle
 * notes) into a redacted {@link JsonlLogEntry}, returning `null` for blank lines or lines already
 * written to `current.jsonl` by LogTape.
 */
export function buildMirroredJsonlEntry(
  rawLine: string,
  options: {
    cat: string;
    pid: number;
    stream?: "stdout" | "stderr";
    level?: LogLevel;
    redact?: boolean;
  },
): JsonlLogEntry | null {
  const clean = rawLine.replace(ANSI_RE, "").replace(/\r$/, "").trimEnd();
  if (!clean.trim()) return null;
  if (options.stream != null && LOGTAPE_CONSOLE_LINE_RE.test(clean)) return null;
  const msg = options.redact === false ? clean : redactText(clean);
  const lvl = options.level ??
    (options.stream ? inferStdioLogLevel(clean, options.stream) : "info");
  return {
    ts: new Date().toISOString(),
    lvl,
    cat: options.cat,
    pid: options.pid,
    msg,
    ...(options.stream ? { props: { stream: options.stream } } : {}),
  };
}

/** Runs PetPlay as a child, mirrors and logs it, and returns the exit code to exit with. */
export async function runLogParent(): Promise<number> {
  const directory = logDirectory();
  let logFile: Deno.FsFile | null = null;
  let logPath = "(not written)";
  try {
    Deno.mkdirSync(directory, { recursive: true });
    logPath = archiveCurrentLog(directory);
    pruneLogs(directory);
    logFile = Deno.openSync(logPath, { createNew: true, write: true });
  } catch (error) {
    console.error(`[petplay log] cannot write a log file: ${error}`);
  }
  const encoder = new TextEncoder();
  let pending = Promise.resolve();
  const toFile = (chunk: Uint8Array) => {
    if (logFile == null) return pending;
    const file = logFile;
    const copy = chunk.slice();
    pending = pending.then(async () => {
      for (let written = 0; written < copy.length;) {
        written += await file.write(copy.subarray(written));
      }
    }).catch(() => {});
    return pending;
  };
  const jsonlPath = logPath.endsWith(".log")
    ? `${logPath.slice(0, -4)}.jsonl`
    : join(directory, CURRENT_JSONL);
  // Both files: testers also send `current.log` by hand. The terminal shows everything.
  const redactFiles = Deno.env.get(LOG_REDACT_ENV) !== "0";
  const forFile = (text: string) => encoder.encode(redactFiles ? redactText(text) : text);
  let jsonlFile: Deno.FsFile | null = null;
  if (logFile != null && Deno.env.get(LOG_JSONL_ENABLED_ENV) !== "0") {
    try {
      jsonlFile = Deno.openSync(jsonlPath, { write: true, create: true, append: true });
    } catch {
      jsonlFile = null;
    }
  }
  const toJsonl = (entry: JsonlLogEntry | null) => {
    if (jsonlFile == null || entry == null) return;
    const file = jsonlFile;
    const copy = encoder.encode(`${JSON.stringify(entry)}\n`);
    pending = pending.then(async () => {
      for (let written = 0; written < copy.length;) {
        written += await file.write(copy.subarray(written));
      }
    }).catch(() => {});
  };
  const stampNote = logLineStamper();
  const note = (text: string, level: LogLevel = "info") => {
    const bytes = encoder.encode(text);
    toFile(stampNote(forFile(text)));
    for (const line of text.split("\n")) {
      toJsonl(
        buildMirroredJsonlEntry(line, {
          cat: "petplay.runlog",
          pid: Deno.pid,
          level,
          redact: redactFiles,
        }),
      );
    }
    return bytes;
  };
  const headerText = header(logPath);
  toFile(forFile(headerText));
  for (const line of headerText.split("\n")) {
    toJsonl(
      buildMirroredJsonlEntry(line, {
        cat: "petplay.runlog",
        pid: Deno.pid,
        level: "info",
        redact: redactFiles,
      }),
    );
  }
  console.log(`[petplay] log file: ${logPath}`);

  // Read now: after an update replaced the file, Linux reports this executable as "(deleted)".
  const launchedFrom = Deno.execPath();
  // On Linux the child gets its own session (`setsid`, which execs in place: same pid, and this
  // process stays its parent). The terminal's Ctrl-C then reaches only this process, which
  // forwards one SIGINT so PetPlay shuts its actors and helper processes down in order, instead
  // of every process in the group dying at once. Without `setsid` (Windows, or no `setsid`), run
  // the child directly: it shares the terminal and receives Ctrl-C itself.
  let ownSession = false;
  const spawnChild = (executable: string) => {
    const options = {
      env: {
        [CHILD_ENV]: String(Deno.pid),
        ...(logFile != null ? { [LOG_JSONL_PATH_ENV]: jsonlPath } : {}),
      },
      stdin: "inherit",
      stdout: "piped",
      stderr: "piped",
    } as const;
    if (Deno.build.os === "linux") {
      try {
        const spawned = new Deno.Command("setsid", {
          ...options,
          args: [executable, ...Deno.args],
        }).spawn();
        ownSession = true;
        return spawned;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    ownSession = false;
    return new Deno.Command(executable, { ...options, args: [...Deno.args] }).spawn();
  };
  let child = spawnChild(launchedFrom);
  note(`[petplay log] child pid ${child.pid}\n`);

  const listeners: Array<[Deno.Signal, () => void]> = [];
  const listen = (signal: Deno.Signal, handler: () => void) => {
    try {
      Deno.addSignalListener(signal, handler);
      listeners.push([signal, handler]);
    } catch {
      // Not every signal exists on every platform.
    }
  };
  // Ctrl-C: the first one shuts PetPlay down cleanly, a second one kills it outright (its helper
  // processes exit when their connection to it closes). In its own session PetPlay does not see
  // the terminal's Ctrl-C, so forward it. Otherwise it already got it: do not forward, because on
  // Windows `kill("SIGINT")` is TerminateProcess, which would skip the clean shutdown.
  let interrupts = 0;
  let userSignaled = false;
  listen("SIGINT", () => {
    userSignaled = true;
    interrupts += 1;
    const force = interrupts > 1;
    if (!force && !ownSession) {
      note(`[petplay log] SIGINT\n`);
      return;
    }
    note(
      force
        ? `[petplay log] SIGINT again; killing PetPlay\n`
        : `[petplay log] SIGINT; forwarding to PetPlay\n`,
    );
    try {
      child.kill(force ? "SIGKILL" : "SIGINT");
    } catch {
      // Already gone.
    }
  });
  listen("SIGTERM", () => {
    userSignaled = true;
    note(`[petplay log] SIGTERM; forwarding to PetPlay\n`);
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
  });

  const mirror = async (
    source: ReadableStream<Uint8Array>,
    sink: WritableStream<Uint8Array>,
    stream: "stdout" | "stderr",
    childPid: number,
  ) => {
    const writer = sink.getWriter();
    const stamp = logLineStamper();
    const redactor = redactFiles ? logLineRedactor() : null;
    const decoder = new TextDecoder();
    let carry = "";
    try {
      for await (const chunk of source) {
        toFile(stamp(redactor ? redactor.push(chunk) : chunk));
        if (jsonlFile != null) {
          carry += decoder.decode(chunk, { stream: true });
          const lines = carry.split("\n");
          carry = lines.pop() ?? "";
          for (const line of lines) {
            toJsonl(
              buildMirroredJsonlEntry(line, {
                cat: "petplay.stdio",
                pid: childPid,
                stream,
                redact: redactFiles,
              }),
            );
          }
        }
        await writer.write(chunk).catch(() => {});
      }
      if (jsonlFile != null) {
        carry += decoder.decode();
        if (carry.trim()) {
          toJsonl(
            buildMirroredJsonlEntry(carry, {
              cat: "petplay.stdio",
              pid: childPid,
              stream,
              redact: redactFiles,
            }),
          );
        }
      }
    } finally {
      if (redactor) toFile(stamp(redactor.flush()));
      writer.releaseLock();
    }
  };
  const restarts: number[] = [];
  const frameGuardEnabled = isSteamFrameHost();
  let killedByFrameGuard = false;
  let status: Deno.CommandStatus;
  for (;;) {
    const running = child;
    const mirrors = Promise.all([
      mirror(running.stdout, Deno.stdout.writable, "stdout", running.pid),
      mirror(running.stderr, Deno.stderr.writable, "stderr", running.pid),
    ]);
    const sample = healthSampler(running.pid);
    const frameGuard = frameGuardEnabled ? createFrameCpuGuard() : null;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
    sample();
    const timer = Deno.build.os === "linux"
      ? setInterval(() => {
        const result = sample();
        note(result.line);
        if (frameGuard && !killedByFrameGuard) {
          const reason = frameGuard(result);
          if (reason != null) {
            killedByFrameGuard = true;
            const bytes = note(reason);
            void Deno.stderr.write(bytes).catch(() => 0);
            signalProcessTree(result.pids, "SIGTERM");
            forceKillTimer = setTimeout(() => {
              signalProcessTree(result.pids, "SIGKILL");
            }, 2_000);
          }
        }
      }, HEALTH_INTERVAL_MS)
      : null;
    status = await running.status;
    if (timer != null) clearInterval(timer);
    if (forceKillTimer != null) clearTimeout(forceKillTimer);
    // Grandchildren may still hold the pipes; bound the drain so the parent exits with its child.
    const drainMs = status.code === RESTART_EXIT_CODE && startedBySteamVr() ? 200 : 2_000;
    await Promise.race([mirrors, new Promise((resolve) => setTimeout(resolve, drainMs))]);
    if (killedByFrameGuard || status.code !== RESTART_EXIT_CODE) break;
    // Restart (classes/restart.ts): run the executable an update put in place, as the next child.
    const now = Date.now();
    restarts.push(now);
    if (restarts.filter((t) => now - t < 120_000).length > 3) {
      note(`[petplay log] restart requested again within two minutes; not restarting\n`);
      break;
    }
    if (startedBySteamVr()) {
      const { restartExecutable } = await import("./restart.ts");
      const executable = restartExecutable(launchedFrom);
      // At once: SteamVR may end this process soon. The new PetPlay stops what is left of this one.
      if (restartOnItsOwn(executable, Deno.args)) {
        note(`[petplay log] restarted ${new Date().toISOString()} on its own: ${executable}\n`);
        status = { success: true, code: 0, signal: null };
        break;
      }
    }
    // Let the old child's helpers release their ports and overlay keys.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    try {
      const { restartExecutable } = await import("./restart.ts");
      const executable = restartExecutable(launchedFrom);
      child = spawnChild(executable);
      note(
        `[petplay log] restarted ${
          new Date().toISOString()
        }: ${executable}, child pid ${child.pid}\n`,
      );
    } catch (error) {
      note(`[petplay log] restart failed: ${error}\n`);
      break;
    }
  }
  for (const [signal, handler] of listeners) Deno.removeSignalListener(signal, handler);
  const footer = note(
    `[petplay log] exited ${new Date().toISOString()} code ${status.code} signal ${
      status.signal ?? "none"
    }\n`,
    status.signal != null || status.code !== 0 ? "error" : "info",
  );
  await Deno.stderr.write(footer).catch(() => 0);
  await pending;
  logFile?.close();
  jsonlFile?.close();

  const unexpectedCrash = killedByFrameGuard ||
    (!userSignaled && (status.signal != null || status.code !== 0));
  if (unexpectedCrash && logFile != null) {
    await handleUnexpectedExit({
      exitCode: status.code,
      signal: status.signal,
      killedByFrameGuard,
      logPath,
      jsonlPath,
    });
  }
  return killedByFrameGuard && status.code === 0 ? 1 : status.code;
}

async function handleUnexpectedExit(info: {
  exitCode: number | null;
  signal: string | null;
  killedByFrameGuard: boolean;
  logPath: string;
  jsonlPath: string;
}): Promise<void> {
  const summary = info.killedByFrameGuard
    ? "Steam Frame CPU overload guard terminated PetPlay"
    : info.signal != null
    ? `exited with signal ${info.signal}`
    : `exited with code ${info.exitCode}`;
  const crashRecord = {
    occurredAt: new Date().toISOString(),
    exitCode: info.exitCode,
    signal: info.signal,
    frameCpuGuard: info.killedByFrameGuard || undefined,
    summary,
    logPath: info.logPath,
    jsonlPath: info.jsonlPath,
  };

  try {
    const { loadSettings } = await import("./settings.ts");
    const {
      buildLogReportBundle,
      clearPendingCrash,
      recordPendingCrash,
      uploadLogReport,
    } = await import("./logReport.ts");

    const crashMeta = {
      occurredAt: crashRecord.occurredAt,
      exitCode: crashRecord.exitCode,
      signal: crashRecord.signal,
      frameCpuGuard: crashRecord.frameCpuGuard,
      summary: crashRecord.summary,
      logFile: info.logPath.split(/[/\\]/).pop(),
    };

    if (loadSettings().autoShareCrashReports) {
      try {
        const bundle = await buildLogReportBundle({
          trigger: "crash-auto",
          crash: crashMeta,
          logPaths: [info.logPath, info.jsonlPath],
        });
        const result = await uploadLogReport(bundle);
        clearPendingCrash();
        console.error(`[petplay] crash report uploaded automatically: ${result.id}`);
        return;
      } catch (error) {
        console.error(
          `[petplay] automatic crash upload failed (${
            error instanceof Error ? error.message : String(error)
          }); saved for next launch`,
        );
      }
    }

    // Default (opt-in off, or auto-upload failed): record locally so next VR launch can offer to share.
    recordPendingCrash(crashRecord);

    if (Deno.stdin.isTerminal() && !Deno.args.includes("--no-crash-prompt")) {
      const { ask } = await import("./cli.ts");
      const ok = await ask(
        `[petplay] PetPlay ${summary}. Share redacted crash logs? [y/N] `,
      );
      if (ok) {
        try {
          const bundle = await buildLogReportBundle({
            trigger: "crash-prompt",
            crash: crashMeta,
            logPaths: [info.logPath, info.jsonlPath],
          });
          const result = await uploadLogReport(bundle);
          clearPendingCrash();
          console.error(`[petplay] crash report uploaded: ${result.id}`);
        } catch (error) {
          console.error(
            `[petplay] failed to upload crash report: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
  } catch {
    // Never mask the original exit code over crash reporting errors.
  }
}

/** Child side: run `onOrphaned` once the logging parent is gone. */
export function watchLogParent(onOrphaned: () => void): void {
  const parent = Number(Deno.env.get(CHILD_ENV));
  if (!Number.isInteger(parent) || parent <= 0 || Deno.build.os === "windows") return;
  const timer = setInterval(() => {
    if (Deno.ppid !== parent) {
      clearInterval(timer);
      onOrphaned();
    }
  }, 2_000);
  Deno.unrefTimer(timer);
}
