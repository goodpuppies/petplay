const denoExit = Deno.exit; // childModule.ts replaces it in child processes

/**
 * `Deno.exit` for a process whose workers may still be inside native code.
 *
 * On Linux `Deno.exit` ends in libc's `exit()`, which runs every loaded library's destructors while
 * the other threads keep going. A worker calling into SteamVR's `vrclient.so` at that moment finds
 * its globals destroyed and segfaults; the process then dies with the wrong exit code, and dumping
 * its core takes up to a minute. `_exit` ends all threads at once and leaves the rest to the
 * kernel. Windows already stops the other threads first.
 *
 * Only for the main thread: in a worker, `Deno.exit` just ends the worker.
 */
export function exitProcess(code = 0): never {
  if (Deno.build.os === "linux") {
    // What Deno.exit does before it exits.
    try {
      globalThis.dispatchEvent(new Event("unload"));
    } catch {
      // Exiting matters more.
    }
    try {
      const { symbols } = Deno.dlopen("libc.so.6", {
        fflush: { parameters: ["pointer"], result: "i32" },
        _exit: { parameters: ["i32"], result: "void" },
      });
      symbols.fflush(null); // native libraries' buffered log lines
      symbols._exit(code);
    } catch {
      // No glibc: exit the ordinary way.
    }
  }
  return denoExit(code);
}
