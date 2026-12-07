/**
 * Single-instance takeover for the PetPlay host process (`petplay/petplayServer.ts`).
 *
 * Launching a new PetPlay (dev or release) automatically terminates any prior PetPlay host
 * sharing the same agent REPL port (default 3987), so two instances never fight over SteamVR
 * overlays, capture sessions, or port 3987.
 *
 * Opt out with `--allow-multiple` or `PETPLAY_ALLOW_MULTIPLE=1`, or run on a custom
 * `--agent-repl-port=<port>` (each port uses its own PID file).
 */
import { join } from "@std/path";
import { stateDir } from "./appPaths.ts";
import { DEFAULT_AGENT_REPL_PORT, getAgentReplPort, wait } from "./utils.ts";

export type HostInstanceRecord = {
  pid: number;
  port: number;
  execPath: string;
  startedAt: string;
};

export function singleInstancePath(port: number = getAgentReplPort(), dir: string = stateDir()): string {
  return join(dir, port === DEFAULT_AGENT_REPL_PORT ? "petplay-host.json" : `petplay-host-${port}.json`);
}

export function isAllowMultipleEnabled(args: readonly string[] = Deno.args): boolean {
  return args.includes("--allow-multiple") || Deno.env.get("PETPLAY_ALLOW_MULTIPLE") === "1";
}

function readRecord(path: string): HostInstanceRecord | null {
  try {
    const parsed = JSON.parse(Deno.readTextFileSync(path)) as Partial<HostInstanceRecord>;
    if (
      parsed &&
      typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0 &&
      typeof parsed.port === "number"
    ) {
      return {
        pid: parsed.pid,
        port: parsed.port,
        execPath: typeof parsed.execPath === "string" ? parsed.execPath : "",
        startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writeRecord(path: string, record: HostInstanceRecord): void {
  try {
    const dir = path.replace(/[/\\][^/\\]+$/, "");
    if (dir && dir !== path) Deno.mkdirSync(dir, { recursive: true });
    Deno.writeTextFileSync(path, JSON.stringify(record, null, 2));
  } catch {
    // Best effort; never block startup if stateDir is read-only.
  }
}

function isPetplayProcessName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.includes("petplay") || lower === "deno" || lower === "deno.exe";
}

async function isPetplayPidAlive(pid: number): Promise<boolean> {
  if (pid <= 0 || pid === Deno.pid || pid === Deno.ppid) return false;
  if (Deno.build.os === "linux") {
    try {
      const cmdline = new TextDecoder().decode(Deno.readFileSync(`/proc/${pid}/cmdline`));
      return cmdline.length > 0 && isPetplayProcessName(cmdline);
    } catch {
      return false;
    }
  }
  if (Deno.build.os === "windows") {
    try {
      const out = await new Deno.Command("tasklist", {
        args: ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
        stdout: "piped",
        stderr: "null",
      }).output();
      if (!out.success) return false;
      const line = new TextDecoder().decode(out.stdout).trim();
      if (!line.startsWith('"')) return false;
      const imageName = line.slice(1, line.indexOf('"', 1));
      return isPetplayProcessName(imageName);
    } catch {
      return false;
    }
  }
  return false;
}

/** Find any other compiled `petplay.exe` processes on Windows (e.g., older releases without a PID file). */
async function findOtherWindowsPetplayPids(): Promise<number[]> {
  if (Deno.build.os !== "windows") return [];
  try {
    const out = await new Deno.Command("tasklist", {
      args: ["/FI", "IMAGENAME eq petplay.exe", "/FO", "CSV", "/NH"],
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!out.success) return [];
    const text = new TextDecoder().decode(out.stdout);
    const pids: number[] = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('"')) continue;
      const cols = line.split('","').map((c) => c.replace(/^"|"$/g, ""));
      const pid = Number(cols[1]);
      if (Number.isInteger(pid) && pid > 0 && pid !== Deno.pid && pid !== Deno.ppid) {
        pids.push(pid);
      }
    }
    return pids;
  } catch {
    return [];
  }
}

async function terminatePetplayPid(pid: number): Promise<boolean> {
  if (!(await isPetplayPidAlive(pid))) return false;
  if (Deno.build.os === "windows") {
    // /T terminates child workers (displayOverlayHost, overlayRenderOwner, screen-streamer).
    const res = await new Deno.Command("taskkill", {
      args: ["/PID", String(pid), "/T", "/F"],
      stdout: "null",
      stderr: "null",
    }).output().catch(() => null);
    const deadline = performance.now() + 2_500;
    while (performance.now() < deadline) {
      if (!(await isPetplayPidAlive(pid))) return true;
      await wait(100);
    }
    return res?.success ?? false;
  }
  try {
    Deno.kill(pid, "SIGTERM");
  } catch {
    return false;
  }
  const deadline = performance.now() + 2_500;
  while (performance.now() < deadline) {
    if (!(await isPetplayPidAlive(pid))) return true;
    await wait(100);
  }
  try {
    Deno.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
  await wait(150);
  return true;
}

/**
 * Claims the host PID file for `port`, terminating any prior PetPlay host instance on that port.
 * Returns a cleanup callback that removes the PID file on shutdown if it still points to us.
 */
export async function claimSingleInstance(options?: {
  port?: number;
  dir?: string;
  log?: (message: string) => void;
}): Promise<{ killedPids: number[]; release: () => void }> {
  if (isAllowMultipleEnabled()) {
    return { killedPids: [], release: () => {} };
  }
  const port = options?.port ?? getAgentReplPort();
  const path = singleInstancePath(port, options?.dir);
  const killedPids: number[] = [];

  const existing = readRecord(path);
  if (existing && existing.pid !== Deno.pid && existing.pid !== Deno.ppid) {
    if (await terminatePetplayPid(existing.pid)) {
      killedPids.push(existing.pid);
      options?.log?.(`stopped previous PetPlay instance (pid=${existing.pid}, port=${port})`);
    }
  }

  // Also catch older compiled `petplay.exe` builds that didn't write `petplay-host.json`.
  if (Deno.build.os === "windows" && port === DEFAULT_AGENT_REPL_PORT) {
    for (const pid of await findOtherWindowsPetplayPids()) {
      if (killedPids.includes(pid)) continue;
      if (await terminatePetplayPid(pid)) {
        killedPids.push(pid);
        options?.log?.(`stopped previous petplay.exe instance (pid=${pid})`);
      }
    }
  }

  const record: HostInstanceRecord = {
    pid: Deno.pid,
    port,
    execPath: Deno.execPath(),
    startedAt: new Date().toISOString(),
  };
  writeRecord(path, record);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const current = readRecord(path);
    if (current?.pid === Deno.pid) {
      try {
        Deno.removeSync(path);
      } catch {
        // Already removed.
      }
    }
  };
  return { killedPids, release };
}
