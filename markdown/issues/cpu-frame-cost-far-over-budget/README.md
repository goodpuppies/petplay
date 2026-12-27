# CPU-side frame cost is far over budget

Status: open
Track: stability-performance, stack-update

## What happens

The GPU/graphics path is fine. The CPU side is technically usable (most users wouldn't notice),
but it's far from the target, and it's the main reason PetPlay feels laggy next to WayVR and other overlays.

## Expected

The most optimized r3f app there is: minimal per-frame CPU while interacting, near zero when idle.

## Next step

Record a baseline first (`deno task overlay:perf`, CPU profile per worker) and attach the run
folder here. Then do the stack update, re-baseline, and work the list in
[stability-performance.md](../../petplay-2.0/stability-performance.md#performance).

## Baseline 2026-10-11 (`--novr`, no SteamVR, commit c211c0c)

Linux, CachyOS, desktop session. `deno task overlay:perf --profile` (synthetic input, webxr
worker only):

| phase   | fps  | r3f avg | r3f max |
| ------- | ---- | ------- | ------- |
| idle    | 53.0 | 0.49 ms | 0.87 ms |
| hover   | 57.5 | 0.49 ms | 0.59 ms |
| trigger | 57.3 | 0.48 ms | 0.73 ms |
| drag    | 59.0 | 0.54 ms | 1.27 ms |
| sweep   | 59.0 | 0.47 ms | 0.53 ms |
| scroll  | 59.3 | 0.46 ms | 0.55 ms |

The CPU profile shows the webxr worker 4% busy over 12 s; GC and timer bookkeeping are at the top.

Process CPU (`top -H`, 10 s windows, `dev --novr`):

- No views: server is about 3% of one core total (worker-3, the webxr actor, at about 2.3%).
- With `client desktop` attached: server about 7% (main 3.5%, webxr 3.5%). The view
  process uses about 15% (its worker-1 at 11%), redrawing a static scene at 120 fps. webxr
  publishes IR about 50 times a second while nothing moves.

So in `--novr` the r3f/scene side is cheap. The cost the user feels in VR has to sit in the
OpenVR path: `uploadRaylibShadowFrame` (raylib rasterization of both eyes and texture upload)
and capture ingest in `displayOverlayHost`. Neither runs without SteamVR, so the next baseline
needs a SteamVR session (`deno task overlay:perf -- --attach` during real use, or the null
driver).

Idle targets that are visible already:

- The desktop view redraws at 120 fps with no new IR and no camera movement.
- webxr re-extracts and re-publishes IR every host frame even when the scene is unchanged.

## 2026-10-11: first idle and transport fixes

- The desktop view only redraws for a new payload, a pending capture, a resize, or every 250 ms.
  Before, it re-rendered the same payload at the window refresh rate.
- stageforge `processBigInts` is copy-on-write (stageforge `ecbfb64`). `runFunctions` used to
  deep-copy every incoming payload in every actor.
- Result with `client desktop` in `--novr`: the view's render worker went from 11% to 6.7% of a
  core, and the view process total from about 15% to about 12%. The rest is mostly the
  websocket relay on both main threads (view about 4.8%, server about 4.1%). The view is a
  separate process (GLFW), so every IR frame crosses the socket. Sending only `leftEye` + `ui` to
  views would shrink that, but the clone/serialize cost measured in-worker is small (0.09 ms per
  frame, mostly the 30 KB UI snapshot).

## Baseline 2026-12-27 (`--novr`, before and after three fixes)

Timings on this machine vary about 2x with its load, so the measure is user-mode instructions per
frame (`perf stat --per-thread -e instructions:u`). Setup: three `--novr` servers, 72 Hz, mods off,
offline, a stand-in renderer that receives the scene; keyboard, one display and the wrist menu in
the scene. Medians of 3 rounds of 5 s, servers taking turns, load 44 to 62. The `webxr` worker, in
millions of instructions per frame:

| scenario                      | before | pointers | + toolbar | + extraction |
| ----------------------------- | ------ | -------- | --------- | ------------ |
| still                         | 11.1   | 7.6      | 7.5       | 6.3          |
| head and hands swaying        | 12.6   | 9.0      | 7.8       | 6.6          |
| pointing at the wrist menu    | 11.6   | 7.9      | 7.8       | 6.7          |
| pointing at a display         | 12.8   | -        | -         | 7.6          |
| dragging a display            | 22.5   | 18.7     | 18.5      | 18.0         |
| window layer hidden           | 3.7    | -        | -         | 3.2          |

"Before" comes from an earlier run than the three other columns. The final build was in both runs
and agreed within 0.1 M still and swaying, 0.4 M at the wrist menu and 1.2 M dragging (16.75 there,
18.0 here). CPU time, before and after in one run: still 6.9 to 5.0 ms per frame, swaying 7.2 to 4.6,
at the wrist menu 6.5 to 4.5, dragging 9.9 to 8.2; hidden did not change. A server that has been
profiled stays slower, so compare fresh ones only.

- Pointers: six of them moved the bounds of every uikit component to world space on every frame.
- Toolbar: its hinge followed the head by micrometres, so the whole scene was resent every frame.
- Extraction: uikit objects went through the mesh lowerers and redundant ancestor walks.

A live SteamVR session on the old code, read-only, load about 33: `webxr` 38.5% of a core at 72 fps,
main thread 5.4%, renderer process about 12%. The renderer drew about 29 fps (paced by the game) and
received about 54 scenes a second. The fixes have not been measured there.

### What is left, by expected gain

1. Dragging costs about three times still: the moved window makes the whole scene count as changed,
   so all of it is encoded and sent (about 72 KB). Sending only the changed surfaces would fix that.
2. uikit's `updateMatrixWorld` recomputes the root's matrix for each component on every frame, also
   when nothing moved: 124 of 709 ms/s busy in the still profile. Needs a change in uikit.
3. Scenes are built at the headset's rate while the renderer draws at the game's. Building only what
   will be drawn saves up to half of them, but must not add latency.
4. stageforge calls `trace` for every message although nothing listens, about 2% of `webxr`.

`deno task overlay:perf` refuses to start next to a live session on 3987, and `--port` does not help:
it is not passed to the server. That server also runs on the real settings, with mods and networking
as set there. Fix both before using it on a machine in use.
