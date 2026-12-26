# OpenXR support

Goal: PetPlay's overlays on OpenXR runtimes, behaving as they do on SteamVR.

Status (2026-12-26): runs by itself on Linux machines without SteamVR, or with `--openxr`
(`deno task dev:openxr`). It shows PetPlay's
whole scene (windows, wrist menu, settings, lasers) as one stereo layer over the running game, and
takes the head, controllers and vibration from the runtime. On a Quest 3 through WiVRn 26.11 it held
the headset's 72 fps with head and controllers tracked, and showed the desktop displays.

**Which runtime:** `classes/xrRuntimeChoice.ts` decides at startup and the log says why
(`VR runtime: …`). `--openxr` and `--steamvr` decide first. Then OpenXR when OpenVR's registered
runtime is not SteamVR (xrizer, OpenComposite: they refuse overlays), or when WiVRn or Monado runs as
the active runtime and SteamVR does not run, or when only an OpenXR runtime is installed.

**One way of working on Linux:** OpenXR boots the same supervised scene as SteamVR
(`createSupervisedScene` in `petplay/main.ts`), with the same actors. Only presentation and tracking
differ. New features go into the shared path; `usesOpenXr()` (`classes/xrRuntime.ts`) marks the few
places that cannot be shared.

It starts without a runtime and connects when one with a headset appears, so it can be left running;
when the runtime goes away it waits for the next. `--openxr` never touches SteamVR.

Not there yet: captured windows and other machines' desktops (`localWindowOverlay.ts` and
`remoteMediaOverlay.ts` show them as SteamVR overlays; here they report an error), hand tracking,
playspace drag, sharp per-panel quads, Windows. NVIDIA is untested: its driver lacks Mesa's
surfaceless EGL platform, so the renderer takes the first EGL device
(`classes/eglHighPriorityContext.ts`), tried only with Mesa.

Without `libopenxr_loader.so.1`, the active runtime's library is loaded directly.

No X server is needed: the renderer makes its EGL context without a window, where SteamVR's goes
through raylib's hidden GLFW window (our raylib's GLFW is X11 only, also under Wayland). What still
needs X11 or XWayland is a real window (`--desktop`) and VRChat's depth, read from its X11 window.

## How the prototype is wired

- `petplay/openXrRenderOwner.ts`: takes the place of `overlayRenderOwner.ts` in its own process and
  answers the same messages, so `webxr`, the wrist menu and the settings actor are unchanged.
- `classes/openXrOverlaySession.ts`: instance, session, frame loop calls, actions, swapchains. It
  binds the renderer's EGL context and copies each eye into a square swapchain.
- Desktop displays: `displayOverlayHost` runs as on SteamVR but makes no overlays (`captureOnly`). It
  writes frames to shared memory and the renderer draws them in the scene, which is what SteamVR's
  projection mode does. The frames are CPU copies; DMA-BUF import in the renderer would avoid that.
- VRChat's world origin: the renderer sends the head's present, unpredicted pose and velocities to
  `petplay/hmd.ts` each frame, which answers `GETHMDPOSITION` as it does from SteamVR. Watchers get
  `STEAMVR { attached: true, overlay: null }`, so the VRChat mod starts the same origin actor.
- Smoothing: the runtime's controller poses are predictions and noisy (measured on a Quest 3 over
  WiVRn: frame-to-frame wobble about as large as slow aiming itself). The cursor filter is shared
  with the native SteamVR quads (`classes/pointerRaySmoothing.ts`), carried windows use
  `RendererCarry`; both step by the frame's display time. WayVR lerps the controller pose by 0.3 per
  10 ms at the source, which is `cursorSmoothingMode: "ema"` with `cursorSmoothing` about 0.46.
- Clicks stay out of the game, and batteries are read, through `libmonado`
  (`classes/monadoControl.ts`), the control library named in the runtime's manifest. It blocks a
  whole game, not one hand, so walking with the free hand lifts the block (`blocksWholeGame`). The
  runtime keeps a block after PetPlay dies; the next session clears it.
- `OPENXRINPUT`, every frame, fills `DirectOpenVrInputSource` (`applyOpenXrInput`), the one place
  the scene reads tracking from. `OPENXRVIEWS` sizes the eyes for the headset.
- `__HEALTH__` of the `renderer` actor has `timings` per frame phase, and `READEYE` dumps an eye.

## Which runtimes

Overlay sessions need `XR_EXTX_overlay`. Monado has it (tested). WiVRn is built on Monado; the installed
26.6.1 library has it too (seen in the binary, not run). **SteamVR's OpenXR runtime does not have it** (no such string in its
`vrclient.so`), so OpenVR stays the backend there; this is a second backend, not a replacement.

## How the OpenVR pieces map

| Today (OpenVR) | OpenXR |
| --- | --- |
| projection overlay per eye (`classes/openVrProjectionOverlays.ts`) | one `XrCompositionLayerProjection`, tagged with the rendered pose and FOV |
| native UI panels and desktop mirrors (`classes/openVrNativeOverlays.ts`) | `XrCompositionLayerQuad`; curved ones `XR_KHR_composition_layer_cylinder` |
| `SetOverlayTexture` with any GL texture | render or blit into the runtime's swapchain images |
| vsync pacing and present window (`classes/openVrOverlayFramePacing.ts`) | `xrWaitFrame` / `xrBeginFrame` / `xrEndFrame`, with the display time predicted by the runtime |
| device-relative overlays | a layer in that device's action space or in `VIEW` space |
| `IVRInput` actions, tip poses, hand skeleton | action sets, aim/grip poses, `XR_EXT_hand_tracking` |

## Differences that shape the design

- **All layers go in one `xrEndFrame`.** OpenVR lets `displayOverlayHost` and the renderer each own
  overlays from their own process. In OpenXR each process would need its own session, so either one
  process submits everything or there are several overlay sessions.
- **The GL context binds to the session**, and swapchain calls must run where it is current. The
  session therefore belongs in the renderer process (`petplay/overlayRenderOwner.ts`).
- **No global overlay list or tracked device indices.** Code that takes a device index or an
  `IVRSystem` pointer needs a runtime-neutral pose source first.
- **Layer count is limited** (16 is the guaranteed minimum); the native path allows 48 overlays.

## Steps

1. [x] Bindings as a submodule, checked against the C ABI and a live runtime.
2. [x] `OpenXrOverlaySession`: instance, overlay session, events, spaces; attach and detach like
       `classes/openVrRuntime.ts`.
3. [x] Present the scene as a projection layer from the renderer process.
4. [ ] Desktop displays in the scene (done); captured windows and remote feeds the same way; then
   quad layers for sharpness.
5. [ ] Controllers and haptics through actions (done); hands (`XR_EXT_hand_tracking`).
6. [x] A real headset through WiVRn; the runtime is chosen at startup.

Frame rate: 79-87 fps of 90 beside live VR and VRChat, at only 720 px per eye; 40-70 while the
machine was also compiling. Measure at a real headset's resolution (`timings` in `__HEALTH__`).

WiVRn: the headset app and the server must have the same protocol version. The runtime is only
registered while the headset is connected; PetPlay notices when it appears (tested with Monado).

## Starting with WiVRn

`"application"` in `~/.config/wivrn/config.json` names one program that WiVRn starts as a systemd
user unit when the headset connects and stops when the session ends. `deno task openxr:register` puts
PetPlay there (with `--watch-webxr`, as `steamvr:register` does); `openxr:status`,
`openxr:unregister` and `openxr:restart` go with it.

Saves reach the renderer too: what cannot be patched into it makes webxr start a new renderer
process (`__HOTREPLACE__`), which blanks PetPlay for a moment and leaves the game alone.

## OpenVR games on WiVRn

VRChat speaks OpenVR, so it needs xrizer (OpenVR on OpenXR). `"openvr-compat-path"` in
`~/.config/wivrn/config.json` points at it (`~/.local/share/xrizer/current` on the dev machine):
WiVRn puts it in `openvrpaths.vrpath` during a session and restores SteamVR's file afterwards, so
Steam games need no launch options. If WiVRn itself is killed the file stays switched; a copy of
SteamVR's is beside it as `openvrpaths.vrpath.steamvr`. PetPlay itself does not use xrizer.

## Testing without a headset

Build Monado with only the simulated driver (others may open real headset hardware), and run its
service with `XRT_COMPOSITOR_NULL=1 SIMULATED_ENABLE=1` and its own `XDG_RUNTIME_DIR`, so it stays
clear of a live SteamVR. Point clients at it with the same `XDG_RUNTIME_DIR` and `XR_RUNTIME_JSON`.
The null compositor accepts layers but draws nothing. To see the composited picture without a window
on the desktop, run the service with `XRT_COMPOSITOR_FORCE_XCB=1` inside
`gamescope --backend headless` (with `DISABLE_GAMESCOPE_WSI=1`, or Monado crashes) and take it with
`gamescopectl screenshot`. `SIMULATED_LEFT=simple SIMULATED_RIGHT=simple` adds controllers, and the
bindings' `examples/overlay_session.ts --scene` stands in for the game.

A test PetPlay beside a live one needs its own `--agent-repl-port`, `--allow-multiple`,
`PETPLAY_SOUND=0`, `PETPLAY_STAGEFORGE_NETWORKING=0`, scratch settings and layout paths, and **all
mods off in those settings**: the avatar mod otherwise connects to the live VRChat over OSC.
