/** Visible launches and a contained working directory for downloaded releases. */
import { basename, dirname, join, resolve } from "@std/path";
import { IN_TERMINAL_ENV, openInTerminal } from "./install.ts";
import { tempDir } from "./appPaths.ts";

export function shouldOpenLinuxTerminal(options: {
  os: string;
  standalone: boolean;
  terminal: boolean;
  args: readonly string[];
  env: Record<string, string | undefined>;
}): boolean {
  const { os, standalone, terminal, args, env } = options;
  return os === "linux" && standalone && !terminal && !args.includes("--no-terminal") &&
    !args.includes("--openvr-attach-only") && !env[IN_TERMINAL_ENV] &&
    !env.PETPLAY_LOG_PARENT_PID && !env.STEAMVR_APPKEY && !env.SSH_CONNECTION && !env.SSH_TTY &&
    Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

export function reopenLinuxReleaseInTerminal(args: readonly string[]): boolean {
  if (
    !shouldOpenLinuxTerminal({
      os: Deno.build.os,
      standalone: Deno.build.standalone,
      terminal: Deno.stdin.isTerminal() || Deno.stdout.isTerminal(),
      args,
      env: Deno.env.toObject(),
    })
  ) return false;
  if (openInTerminal(args)) return true;
  console.error("[petplay] no terminal could be opened; continuing with file logging");
  return false;
}

export function releaseWorkingDirectory(executable: string): string {
  // Linux's usual binary is itself named petplay, so a sibling directory needs another name.
  return join(dirname(executable), basename(executable) === "petplay" ? "petplay-data" : "petplay");
}

/** Only normal release startup changes cwd; CLI file arguments keep their original meaning. */
export function createReleaseWorkingDirectory(executable: string, fallback: string): string {
  const preferred = releaseWorkingDirectory(executable);
  for (const path of new Set([preferred, join(dirname(executable), "petplay-data"), fallback])) {
    try {
      Deno.mkdirSync(path, { recursive: true });
      // Prove it is writable before changing cwd (read-only media can contain the folder).
      const probe = Deno.makeTempFileSync({ dir: path, prefix: ".writable-" });
      Deno.removeSync(probe);
      return path;
    } catch { /* Try the sibling fallback, then the per-user cache. */ }
  }
  throw new Error("PetPlay cannot create a writable working directory");
}

export function prepareReleaseWorkingDirectory(): void {
  if (!Deno.build.standalone) return;
  // Explicit file overrides were relative to the launching shell before this change.
  for (
    const name of [
      "PETPLAY_SETTINGS_PATH",
      "PETPLAY_SPATIAL_LAYOUT_PATH",
      "PETPLAY_VRC_TRUST_PATH",
    ]
  ) {
    const value = Deno.env.get(name);
    if (value) Deno.env.set(name, resolve(value));
  }
  const streamer = Deno.env.get("PETPLAY_SCREEN_STREAMER");
  if (streamer && /[\\/]/.test(streamer)) {
    Deno.env.set("PETPLAY_SCREEN_STREAMER", resolve(streamer));
  }
  Deno.args.splice(0, Deno.args.length, ...absoluteReleaseArguments(Deno.args));
  const path = createReleaseWorkingDirectory(Deno.execPath(), join(tempDir(), "work"));
  Deno.chdir(path);
  console.log(`[petplay] working files: ${path}`);
}

/** Preserve path-bearing launch arguments when the process later changes its cwd. */
export function absoluteReleaseArguments(args: readonly string[]): string[] {
  return args.map((arg) => {
    const match = /^(--(?:webxr-cpu-profile|deno-cpu-profile|path))=(.+)$/.exec(arg);
    return match ? `${match[1]}=${resolve(match[2])}` : arg;
  });
}
