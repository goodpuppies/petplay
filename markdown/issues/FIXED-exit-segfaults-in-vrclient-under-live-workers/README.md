# PetPlay segfaults in vrclient.so while exiting, and does not restart

Status: fixed 2026-12-29 (`classes/exitProcess.ts`, stageforge `shutdownAll({ final: true })`)
Track: stability-performance

## What happens

On 2026-12-29 at 01:56:47 a requested restart logged `restarting! WOOF~` and then died with SIGSEGV
instead of exit code 75, so the logging parent did not start PetPlay again. Writing the core kept the
old process around for another minute.

Two threads in the core (pid 856251):

- main: `exit()` → `vrclient.so`'s exit handler, destroying the library's globals;
- `worker-86`: in `IVRSystem::GetDeviceToAbsoluteTrackingPose` (`vrclient.so + 0x230df3`), reading one
  of those globals, now null.

Two causes:

1. `Deno.exit` ends in libc's `exit()`, which runs library destructors while workers keep running.
2. A worker was still calling OpenVR because hot reload brought `webxr` (and the mods) up again at
   01:56:43, after `shutdownAll` had shut it down: files had been saved just before the restart.

## Fix

- `exitProcess` ends the process with `_exit` on Linux, in the server and in child processes.
- `shutdownAll({ final: true })` stops hot reload, waits for actors being created, and refuses new ones.

## Evidence

Two workers polling poses from a running SteamVR while the main thread exits with 75: `Deno.exit` gave
139 in 12 of 12 runs, `exitProcess` gave 75 in 12 of 12. Tests: `classes/exitProcess.test.ts`,
`submodules/stageforge/test/finalShutdown.test.ts`.
