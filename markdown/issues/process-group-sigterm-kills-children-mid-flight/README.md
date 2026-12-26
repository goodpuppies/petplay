# Process-group SIGTERM kills children mid-flight

Status: partly fixed 2026-12-26 (actor child processes; the native capture helper is left)
Track: stability-performance

A single-process SIGTERM shuts down cleanly. A process-group SIGTERM (what a terminal Ctrl-C,
systemd and some launchers send) kills the capture helper and overlay children before the
parent can tear them down in order. This matters for SteamVR auto-launch and systemd, which
both signal the whole group.

Fix direction: put children in their own process group/session and have the parent own their
shutdown.

Source: `docs/ARCHITECTURE.md` §9.

## 2026-10-12: checked in `--novr`

`kill -TERM -<pgid>` on a `dev --novr` server with the decoupled desktop view attached (a
`{ worker: "process" }` child in the same group). The shutdown was clean: every actor was shut down
in order, webxr ran its native cleanup, and the log ends `CLEAN` / `exit! WOOF~`. No child-exit
error, no respawn. Afterwards the scheduler logs ~140 harmless "Root "root_0" not found" lines.

That leaves the case this issue is about: the display overlay host and the capture helper, which
only run with SteamVR. If the fix turns out to be needed, it's cheap and safe. Spawn them
`detached: true` (their own session), so a group signal only reaches the parent:

- the IPCWorker child exits once its WebSocket closes (`WebSocketWorkerHost.ts`);
- the capture helper stops when its stdin closes;

so neither is orphaned if the parent dies.

## 2026-12-26: actor child processes fixed

Stopping the systemd unit killed `overlay_renderer` and `display_overlay_host` under the host on
every restart. The log said they died, and Toaster buzzed with "Several parts of PetPlay ran into
errors" as the picture went away.

`detached: true` would not have helped: systemd signals the whole cgroup, whatever the session.
`WebSocketWorkerHost.ts` ignored SIGINT for this reason and now ignores SIGTERM too, so the host
shuts these processes down in order. They cannot outlive it: they exit when their socket closes.
Checked with a `--novr` server in a systemd unit with a `{ worker: "process" }` actor: before, "died"
and a 5 s shutdown timeout; after, neither. Not yet checked with SteamVR.

Left: the native helpers still end on the group's SIGTERM.
