/**
 * Processes PetPlay starts end when PetPlay is gone, however it went: closed, crashed or killed.
 *
 * The native helpers (`petplay-media`, `screen-streamer`) watch the process named in
 * `STAGEFORGE_PARENT_PID` (`exit_with_parent` in `submodules/stageforge/rust/src/parent.rs`).
 * PetPlay's own child processes (`childModule.ts`) use {@link exitWithParent}, and other people's
 * programs that run as long as PetPlay does start through {@link boundCommand}.
 */
const PARENT_PID_ENV = "STAGEFORGE_PARENT_PID";
const CHECK_MS = 1_000;

/** From here on, everything this process starts can tell whose it is. */
export function announceAsParent(): void {
  Deno.env.set(PARENT_PID_ENV, String(Deno.pid));
}

/**
 * Ends this process once the PetPlay that started it is gone, and becomes the parent of what it
 * starts itself. On Windows, Deno already ends its child processes with it.
 */
export function exitWithParent(): void {
  const parent = Deno.ppid;
  const announced = Deno.env.get(PARENT_PID_ENV);
  announceAsParent();
  if (Deno.build.os === "windows" || announced !== String(parent)) return;
  Deno.unrefTimer(setInterval(() => {
    if (Deno.ppid !== parent) Deno.exit(0);
  }, CHECK_MS));
}

function installed(command: string): boolean {
  return (Deno.env.get("PATH") ?? "").split(":").some((dir) => {
    try {
      return Deno.statSync(`${dir}/${command}`).isFile;
    } catch {
      return false;
    }
  });
}

/**
 * `Deno.Command` for a program that does not know of PetPlay (`playerctl`, `busctl`). Many only
 * notice that nobody reads them when they next have something to say, which can be never. Linux
 * ends it with the thread that started it (util-linux's `setpriv`, which becomes the program: the
 * process id is the program's own); without `setpriv` it starts as usual.
 */
export function boundCommand(command: string, options: Deno.CommandOptions): Deno.Command {
  // Not installed: `spawn` says so, as callers expect, where `setpriv` would start and then fail.
  if (Deno.build.os !== "linux" || !installed("setpriv") || !installed(command)) {
    return new Deno.Command(command, options);
  }
  return new Deno.Command("setpriv", {
    ...options,
    args: ["--pdeathsig", "TERM", "--", command, ...options.args ?? []],
  });
}
