# Lab: SteamVR from anywhere, in 2D or WebXR

**Status:** Phase 1 (`deno task lab`) done 2026-11-30; phases 2–5 planned.

Goal: `deno task lab` starts a synthetic SteamVR and puts up one tailnet website. From any
browser, at home or remote over Tailscale, that website is a SteamVR client: a flat 2D view
driven by mouse and keyboard, or WebXR (Quest Browser), which is the same session in a
headset. PetPlay is seen as SteamVR draws it, inside the stream. A native three.js render of
PetPlay's scene is an option layered on top, not the default.

## What exists

| Piece | Where | Notes |
| --- | --- | --- |
| Headless synthetic SteamVR + media | `utils/petplay-ovrdriver-lab.py run --headless-display --media-socket` | `--headless-display` excludes `--driver-direct`, which `vrlab up` uses for `vrlab eye` |
| Media worker / gateway | `petplay-media`, `petplay-media gateway` | Gateway serves the viewer on 4471 (`src/web.rs`) and WebTransport on 4470 (cert pinned by fingerprint, so an IP literal works) |
| Viewer | `petplay_mediatransport/web/src/viewer.ts` | 2D canvas (single eye / left / stereo), remote pointer input (`?input=`), WebXR VR/AR (`xr.ts`, hot-swapped `presenter.ts`) |
| XR uplink | `utils/xr-client-bridge.ts` (`classes/xrClientBridge.ts`) | Headset poses + buttons → `SETHMDPOSE` / `SETCONTROLLERPOSE` / `SETCONTROLLERINPUT` |
| 2D input → PetPlay | [remote-scene-controls.md](../remote-scene-controls.md) | Pointer → PetPlay gizmos that move the synthetic controllers; dashboard / trigger buttons |
| Native scene render | `web/scene-stream/` ([scene-stream](../scene-stream/README.md)) | PetPlay's scene in three.js from the scene store; no WebXR yet |
| Supervisor prototype | `_scratch/serve-tailnet-xr.py` | Does all of this in sequence, with `homepc.tail7771a7.ts.net`, `100.70.150.14` and `192.168.1.101` hard-coded |
| vrlab | `utils/vrlab.ts`, `utils/vrlab/stack.ts` | Desktop-visible lab, keepalive, PetPlay, VRChat; `hand`, `press`, `osc`, … |

The viewer is already most of the unified client. What's missing is in the 2D mode, which can
look at SteamVR but not *be* the headset, and in the plumbing: three sockets, three ports, and
hand-built URLs.

## Phase 1: `deno task lab`

`utils/lab.ts`, in Deno, built from `utils/vrlab/stack.ts`'s pieces rather than the Python
supervisor.

- `deno task lab` (`up`): headless lab with Touch controllers → media worker → gateway →
  keepalive → bridge → tailnet routes. Prints the URL and returns. The processes are detached,
  as with vrlab; logs go to `logs/lab/`.
- `deno task lab down` stops them in reverse order, removes only the routes the lab added,
  and the lab restores SteamVR settings. `deno task lab status` reports each piece and the URL.
- Refuses to start while a non-lab SteamVR is running, like vrlab.
- No VRChat. PetPlay: see open questions.
- Names and addresses come from `tailscale status --json` (`Self.DNSName`, `TailscaleIPs`),
  never hard-coded.
- **One tailnet-only HTTPS origin.** `tailscale serve --set-path` puts the viewer at `/` and
  the bridge at `/xr` on one port. The bridge's origin check becomes that one origin, and the
  page finds its sockets relative to itself, so the URL needs no query string. `tailscale serve`
  is reachable only from the tailnet; `tailscale funnel` is what publishes to the internet, and
  the lab never uses it. HTTPS is required, not optional: WebXR and WebTransport only run in a
  secure context, and plain HTTP to a tailnet IP isn't one (only localhost is). The one public
  trace is the hostname, which appears in Certificate Transparency logs when its certificate is
  issued.
- Media (WebTransport, UDP) can't go through `tailscale serve`. The page connects to the
  gateway directly: the tailnet IP by default (remote is the main case), plus a LAN candidate
  the gateway advertises in `/config.json` that the page tries first and drops after a short
  timeout. Today `?media=192.168.1.101` is set by hand because Tailscale dropped ~13% of frames
  at 80 Mbps. Remote bitrate defaults stay at today's 12 Mbps.
- vrlab's driver-level commands (`hand`, `press`, `stick`, `osc`) should keep working against
  this lab; `eye` does not (headless has no driver-direct buffers).

Exit: one command, one URL, a Quest on the tailnet enters VR and a laptop sees the 2D view.

**Done 2026-11-30** (`utils/lab.ts`). `up` prints `OPEN https://<host>:8449/` and a `LAN` URL
with `?media=<LAN IP>`; the LAN candidate is still manual, not tried automatically. Headless
Chromium decoded the stream from both URLs. Through the tailnet route the bridge returned 101
for the page's origin and 403 for a foreign one; `tailscale serve` passes `/xr` through unchanged.
`down` removed both routes, stopped everything and restored the SteamVR settings. The viewer
opens its bridge at `wss://<page host>/xr` by default on an HTTPS page (`?xr=` alone turns
that off). Not yet: a Quest session through the lab.

Fixed on the way: the keepalive (`utils/petplay-ovrdriver-lab-probe.ts --hold-open=forever`)
exited right after "Holding" (a bare pending top-level promise doesn't keep Deno alive), so a
lab survived only as long as something else held the runtime. It now holds on signal
listeners.

## Phase 2: one client, two modes

The viewer is the page. One session (media receiver + one uplink socket) and a mode switch:

- **WebXR**: as today.
- **2D**: a real SteamVR client rather than a viewer: one eye (or stereo) on the canvas, with
  the head and hands driven by the 2D controller below.
- Switching mode keeps the session; leaving WebXR returns to 2D without reconnecting.
- Input sources are pluggable on the page (`xrSource`, `desktopSource`) and produce the same
  uplink messages: pose, inputs, frame time and sequence. Latency tagging, prediction and the
  pose ring apply to both.

### The 2D controller

The mouse points straight at whatever SteamVR shows: the dashboard, overlays, VRChat's UI,
PetPlay's UI. No gizmos. The page turns the cursor into a controller pose and sends it through
the uplink, like a headset's hand. Every consumer then does its own hit testing as usual:
SteamVR's overlay laser, VRChat's raycasts, and PetPlay's @react-three/xr pointer events. None
of them can tell it apart from a real hand.

- **Cursor → ray.** The page knows the shown eye's projection (the driver's fov tangents and
  IPD, from `/config.json`) and the head pose it sent. The cursor pixel gives a ray from that
  eye.
- **Ray → controller pose.** Place the right controller so its *aim* ray lies on the cursor
  ray: origin a few cm in front of the eye, along the ray. Because the origin is on the eye
  ray, the aim ray covers the cursor pixel at every depth, so no depth is needed. The
  grip-to-aim offset is the Touch profile's (the `tip` component, as OpenVR reports it). It is
  measured once per input profile, not guessed. VRChat and SteamVR may use different aim
  offsets; check each against the cursor.
- **Buttons.** Left click is the trigger, right click the grip. The wheel is the stick (scroll
  lists), and keys give A/B, the stick click and system (the dashboard).
- **Head.** Mouse-look on a held modifier or the middle button, WASD to move. When looking
  around stops, the controller re-aims at the cursor's new ray.
- **Left hand.** Parked out of view, or toggled to take the pointer for two-handed actions.
- **What shows.** The controller model sits right at the cursor, so it can serve as the
  cursor. If the hand model gets in the way (VRChat avatar hands), push the origin further
  along the ray, still on the eye ray.

**First slice done 2026-11-30** (`web/src/desktop.ts`, `bridge.ts`). The bridge sends each
controller's tip (`classes/openVrControllerAim.ts`) and hands control to the newest browser.
SteamVR's laser at first pointed 40° off the cursor: the synthetic Touch had a generic render
model and no `/pose/tip`, so SteamVR aimed the raw pose while PetPlay aimed the model's tip.
The driver now reports the Quest 3 Touch Plus model and declares its tip; the laser lands on the
cursor. While 2D drives, the controllers show a geometry-free model (`SETCONTROLLERMODEL`), and
SteamVR applies the swap live. Not yet checked: VRChat's aim, PetPlay's own laser offset setting.

**Live eyes (2026-11-30).** The streamed picture's size is fixed per session (headless display,
buffer pool and encoder), but the eyes are not: driver `SETDISPLAYEYES` sets the tangents, IPD and
render size through `SetDisplayEyeToHead` / `SetDisplayProjectionRaw` /
`SetRecommendedRenderTargetSize`, then sends `VREvent_LensDistortionChanged`. Without that event,
vrserver reported the new projection but vrcompositor kept drawing the old one (ALVR sends it
too). In 2D the page asks for eyes with the picture's own aspect (90° wide); a headset entering
VR sends its views and the bridge gives the eyes those. Verified in 2D at 3840×1080
(`deno task lab --size=3840x1080 --bitrate=20000000`): one 1920×1080 eye, 16:9, cursor on
target. Not yet checked: VRChat and PetPlay following a switch, the switch into VR on the Quest.

**2D eyes sit at the head centre (IPD 0).** A flat view of one eye has no use for stereo. At
IPD 0, head-locked things land where they were placed in whichever eye the page shows, and the
cursor ray starts at the head. The driver and bridge accept 0 alongside 40–90 mm.

**PetPlay's wrist menu in 2D.** The wrist is somewhere in front of the eye, not in view, so
while the wrist hand's controller wears the hidden model (`petplay_touch_hidden_*`, which is how
PetPlay recognises 2D), the panel is head-locked in the bottom-right corner (`cornerWristHud`,
sized from the eye's lens) and the mouse's controller clicks it
(`classes/environment/wristMenu/desktopHud.tsx`). It goes back on the wrist when the models
return. PetPlay renders through a wider overlay lens of its own, so the HUD is sized from the
headset's lens, which the webxr actor polls each second (`classes/headsetLens.ts`). Checked in the
lab: head-anchored, at 34 % of the 2D view's height in the bottom-right corner.

**Fill the view (2026-12-10).** In 2D, pulling a held window close (the wheel, which is the
stick) snaps it to fill the view once it is within 1.25× of the distance where it just fits the
headset's lens: square to the view, centred, front face at that distance. Pulling further does
nothing, so it can't pass through the eye; pushing moves it away again
(`classes/environment/fillView.ts`, wired into `GrabBox`'s push/pull).

**The page UI (2026-12-10).** The page's chrome is uikit on the server, not DOM: `labui/`
(contract in `labui/protocol.ts`). `labui/server.ts` (lab piece `ui`, route `/ui`, under `deno
run --watch`) runs one headless tab worker per page (`rdp/classes/browserTab.ts`, as the rdp app
does) and streams it as raythree deltas. The page loads `/ui/overlay.js`, which draws the store
on a transparent canvas over the video (`web/scene-stream/sceneView.ts`) and gives the UI only
the input that lands on it (a ray through the replica's UI, `SceneView.hitsUi`); everything else
goes to the video and the 2D controller as before. The page states its status, view, WebXR and
2D-control state; the UI asks it for actions. Fullscreen and entering WebXR answer a click within
the page's transient activation, so they still count as a user gesture. Tab opens the UI's text
field for VRChat (keys go to the UI until it closes). While the UI server is unreachable for 3 s
the page's own header comes back. `?ui=0` keeps the header; `?ui=1` loads the UI on a page
without a bridge (view-only, for tests). A UI save restarts the server; open pages reconnect and
swap in the new overlay without reloading. Verified in headless Chromium against the live lab:
pill click opens the menu, the view buttons switch the view, clicks on the picture stay the
video's, text entry round-trips. Not yet: IME composition in the text field (keys only, plus
paste).

**Debugging the page (permanent).** The UI server also listens on `127.0.0.1:3996` (loopback
only): `GET /pages` lists connected pages (id, user agent, last reported state) and `POST /eval
{code, page?, timeoutMs?}` runs JavaScript in a page and returns the JSON of its result. The
code is the body of an async function with `renderer`, `canvas`, `view`, `camera` and `replica`
in scope, plus the page's own globals (`document`, the video). From the shell: `deno task lab
pages` and `deno task lab eval [--page=N] '<code>'`, e.g. `deno task lab eval 'return
getComputedStyle(document.querySelector("#video")).backgroundColor'`. This reaches any browser
connected to the lab, including a remote Windows Chrome over the tailnet. PetPlay's own actors
stay on the agent REPL (`127.0.0.1:3987`). A page whose socket outlived a server restart
doesn't show up until it reconnects (reload it).

**PetPlay in the lab.** `lab up` starts PetPlay the way SteamVR does: `launch-petplay.sh`, with
your real settings and layout and `--watch-webxr`. It runs as the `petplay-steamvr` user unit.
SteamVR never autolaunches it in a lab session. `lab down` stops it; `--no-petplay` leaves it
out.

This replaces the remote-scene-controls gizmo path ([remote-scene-controls.md](../remote-scene-controls.md))
for driving controllers. It needs only SteamVR, not PetPlay, and the gizmos then stay a PetPlay
editing tool. To check it, a `vrlab eye`-style readback, or PetPlay's own pointer-hit
reporting, compares the hit pixel with the cursor pixel at several depths and for each
consumer.

### VRChat 2D controller

Goal: with VRChat open, the keyboard and mouse play VRChat the way its desktop mode does, while
SteamVR and VRChat stay in VR mode and the page shows the stream. The SteamVR dashboard keeps
today's controls.

**Who decides the mode: the bridge.** It is already an OpenVR background app
(`OpenVrControllerAim`). Twice a second it reads:

- the scene app, `IVRApplications::GetApplicationKeyByProcessId` of
  `IVRCompositor::GetCurrentSceneFocusProcess`; VRChat is `steam.app.438100`;
- `IVROverlay::IsDashboardVisible`.

It identifies the app by the scene process's executable (`VRChat.exe` under Proton), because
these bindings' `GetApplicationKeyByProcessId` can't return the key. It tells the page
`{type: "xr-bridge-mode", mode: "steamvr" | "vrchat", app, dashboard}`. Mode
`vrchat` means VRChat has scene focus and the dashboard is closed. The page shows the mode in
its status line and routes keys by it. The bridge decides rather than the page because one
place sees both facts, and a headset session can use the same signal later.

**Keys and mouse per mode** (VRChat's own Touch bindings, `bindings_oculus_touch.json`: left
stick `move`, right stick `rotate`, right A `jump`, left Y `menu`).

| Input | `steamvr` (and while the dashboard is open) | `vrchat` |
| --- | --- | --- |
| WASD | move the head in the playspace | left stick: walk; Shift: a slow walk (35 % deflection) |
| Q / E | head down / up | right stick: turn |
| Space | — | right A: jump |
| R | — | the non-aiming hand's upper button (left Y / right B): VRChat's menu. Tap: quick menu. Hold: the radial opens after 0.9 s; while R stays held, the mouse steers that hand's stick and the left button is its trigger |
| H | swap the aiming hand | the same |
| Right-drag | look (head yaw/pitch) | the same; VRChat's body follows the head |
| Mouse, left click | point and pull the trigger with the right controller | the same |
| Alt + left click | grip (grab) | the same |
| M | left system: SteamVR dashboard | the same |
| Tab | — | a text box for VRChat. OSC can't type into VRChat's keyboard, so Enter puts the text on this machine's clipboard (KDE Klipper over D-Bus, which Wine pastes from) for that keyboard's paste key; Shift+Enter posts to the chatbox (OSC `/chatbox/input`); Tab/Esc closes |

In `vrchat` mode the head stays where it is. Leaving the mode puts the keys back on the head.

**Channel for locomotion: the synthetic controllers' sticks (recommended).** This is the path
the arrow keys already take. It needs no VRChat setting, works for any SteamVR game, and goes
through the driver's existing input. VRChat's default Touch bindings put movement on the left
stick and turning on the right; whether turning is snap or smooth is VRChat's own setting.
The alternative is VRChat's OSC input (`/input/Vertical`, `/input/Horizontal`,
`/input/LookHorizontal`, `/input/Jump`). It doesn't depend on bindings, but it needs OSC turned
on in VRChat and works for VRChat only. It stays the fallback if the sticks fight VRChat's
bindings.

**The menu hand.** VRChat's menus attach to the hand that opened them, which would otherwise
hang out of view by the hip. In VRChat mode that hand (the non-aiming one) always holds the menu
pose, so whatever VRChat has open is readable. The page can't see VRChat's menu state; an
earlier version tracked it from R presses and drifted whenever VRChat closed a menu itself. The
cost is that the avatar's hand is always in the lower middle of the view in VRChat mode.

The pose starts from the vrlab radial recipe (`utils/vrlab/camera.ts`,
[vrlab-vrchat-radial-menu.md](../vrlab-vrchat-radial-menu.md)). It is moved 55 cm out and 19 cm
to the hand's side, then turned (`MENU_VIEW_TURN`: yaw −23°, pitch +30°, roll −13°, mirrored for
the right hand) so the quick menu beside the hand faces the eyes square-on, following the view.
It was tuned against stream frames; the radial with this pose is not yet checked.

**The aiming hand at arm's length.** Its tip sits 40 cm in front of the eye on the cursor
ray (`TIP_DISTANCE`), not 12 cm. Anywhere on that ray keeps the laser on the cursor pixel at
every depth. Checked: VRChat's quick-menu hover follows the cursor. At arm's length the hand is
small and pivots around the camera instead of filling the view. Behind the eye also aims right,
but it puts the avatar's arm behind its head.

**VRChat's laser.** VRChat aims from `/pose/raw` with an offset of its own (its Touch bindings
bind only `pose/raw`), not SteamVR's tip. With the tip on the cursor ray, SteamVR's dashboard was
exact but VRChat's pointer landed about +32 px right and +27 px low. Measured from VRChat's pointer
dot on the quick menu (headless page, stream frames, 3 cursor points) at two tip distances:

| tip distance | right | down |
| --- | --- | --- |
| 40 cm | +32 px | +27 px |
| 20 cm | +32 px | +45 px |

The horizontal miss doesn't depend on distance: VRChat's ray starts 1.8 cm right of the tip. The
vertical one does: the ray is tilted 3° (0.052 rad) down, starting 7 mm lower (this takes the menu
at ~55 cm). In VRChat mode the aiming hand is placed so that this ray, not the tip, lies on the
cursor line. Checked: the dot is within ~3 px of the cursor at all three points.

That correction lives in the render model, not the page. In VRChat mode the bridge switches the
hidden hands to `petplay_touch_hidden_vrchat_near_*`, whose `tip` is VRChat's pointer ray (generated
from the hidden models with the offset above; the left hand is mirrored, unmeasured). SteamVR and
PetPlay take their aim from the model's tip, so all three aim along one line; the tip sits 35 cm back
along that ray, toward the eye, like the 2D models', so a window nearer than the hand still takes
the ray. The page just puts the tip on the cursor, with the tips the bridge resends after each model switch
(`xr-bridge-aim`). The driver's `SETCONTROLLERMODEL` takes `aim: "vrchat" | "tip"`.

**Radial control.** Holding R holds the menu button for 0.9 s, the hold VRChat opens the radial
for, on release. While R stays held after that, mouse travel since that moment is the menu
hand's stick (full deflection at 120 px) and the left button its trigger. The cursor stays
where it was. Letting go of R centres the stick.

**Done (2026-11-30):** steps 2 and 3, Alt+click grab, the menu hand, H to swap the aiming hand,
and radial control. Not yet checked in VRChat: walking,
turning, jumping, the menu, its laser.

**Steps.**

1. Check what already works. Does VRChat's laser follow the cursor (the tip pose)? Do the arrow
   keys walk? Does the quick menu open from the left menu button?
2. Have the bridge read the mode and send `xr-bridge-mode`; show it on the page.
3. Route keys by mode in `desktop.ts` (hot-swappable): WASD → left stick, Q/E → right stick,
   Space → A, Esc → left menu.
4. Optional: a key to force `steamvr` mode while VRChat runs, e.g. to walk the head in
   roomscale.

Decided: Q/E turn and right-drag looks; R for the menu, since it also opens the radial; Shift
slows down rather than runs.

## Hot reload

Same rule as the rest of PetPlay: a save shows up in the running lab without restarting it.

| Piece | On save | Survives |
| --- | --- | --- |
| Bridge (`utils/xr-client-bridge.ts`, `classes/xrClientBridge.ts`) | stageforge `HotReload` patches it in place after `deno task check` | socket, driver proxy, the browser's session |
| 2D controller (`web/src/desktop.ts`) | `lab`'s `web` watcher rebuilds `dist/desktop.js`; the page swaps it (`hot.ts`) with the old one's snapshot | video, bridge connection, head pose, cursor |
| XR presenter (`web/src/presenter.ts`) | rebuilt; the XR shell swaps it (as before) | the immersive session |
| Rest of the page (`viewer.ts`, `bridge.ts`, …) | rebuilt; the page reloads itself, after a WebXR session ends | the lab (the bridge takes the new connection) |
| Gateway, worker (Rust) | `deno task lab restart gateway` / `worker` | SteamVR |
| Driver (Zig) | `zig build` in `submodules/petplay_ovrdriver`: vrserver swaps the new build in ([HOT-RELOAD.md](../../submodules/petplay_ovrdriver/HOT-RELOAD.md)) | devices, held poses, live eyes, the bridge's control session |
| Driver handover layout, shim, compositor-side code | `lab down` and up | |

Build stamps (`/build/<name>.js`) hash the module's content: bun rewrites every output on any
change, and only a module whose code changed may swap. A bridge change a patch can't carry
(top-level code) logs `[hot] … restart to apply`: `deno task lab restart bridge`.

Next: the driver. A thin shim that SteamVR loads could keep the devices and the socket and
reload the implementation `.so`, so the driver hot-reloads like the rest.

## Phase 3: one uplink

Fold the bridge into the gateway's origin, or move poses onto the media path (gateway → iroh
→ source, listed in [webxr-client.md](../webxr-client.md) under next steps). Either way, a
remote client needs only the page URL. This decides whether the bridge stays a Deno process.

## Phase 4: retire the standalone page

The unified page replaces the old viewer page outright; by default it behaves as the old one
did. The prototype supervisors in `_scratch/serve-tailnet-*.py` are dropped.
[webxr-client.md](../webxr-client.md) points here for running it.

## Phase 5 (option): native PetPlay layer

`?scene=1`, or a toggle, adds the scene-stream render over the video. It suits sharp text
and head-locked latency for PetPlay's own UI. It needs PetPlay's overlay left out of the
encoded stream so it doesn't show up twice, and tracked nodes fed from the client's own
poses (late latching). In 2D the same renderer draws with the 2D source's head camera.
Off by default.

## Open questions

1. **PetPlay in `lab up`**: start it by default (as `vrlab up` does), or opt in with
   `--petplay`? Today's live PetPlay runs against the real SteamVR, which the lab refuses
   to run beside.
2. **Persistence**: should the tailnet route survive `lab down` (and point at nothing) so
   the URL can be bookmarked, or be removed as the prototype does?
3. **Port**: reuse 8449 (existing bookmarks), or pick a new one for the unified page?
4. **Headset geometry**: keep passing `--fov-tangents` / `--ipd` by hand, or have the lab
   remember the last `XR_VIEWS` a headset reported and use it on the next start?
5. **2D head control**: a free-flying camera or a seated, mouse-look head; and does the 2D
   mode need its own display profile (resolution, FOV), or does it share the headset's?
