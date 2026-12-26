# OpenXR support

Goal: PetPlay's overlays on OpenXR runtimes, behaving as they do on SteamVR.

Status (2026-12-26): the FFI bindings are in (`submodules/openxr-ts-bindings-deno`) and an overlay
session runs on Monado with a simulated headset. Nothing in PetPlay uses them yet.

## Which runtimes

Overlay sessions need `XR_EXTX_overlay`. Monado has it (tested). WiVRn is built on Monado and should
have it (not tested). **SteamVR's OpenXR runtime does not have it** (no such string in its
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
2. [ ] `OpenXrRuntime`: instance, overlay session, events, spaces; attach and detach like
       `classes/openVrRuntime.ts`.
3. [ ] Present the scene as a projection layer from the renderer process.
4. [ ] Panels and desktop mirrors as quad layers.
5. [ ] Controllers, hands and haptics through actions.
6. [ ] Runtime selection at startup, then a real headset through WiVRn.

## Testing without a headset

Build Monado with only the simulated driver (others may open real headset hardware), and run its
service with `XRT_COMPOSITOR_NULL=1 SIMULATED_ENABLE=1` and its own `XDG_RUNTIME_DIR`, so it stays
clear of a live SteamVR. Point clients at it with the same `XDG_RUNTIME_DIR` and `XR_RUNTIME_JSON`.
The null compositor accepts layers but draws nothing, so it cannot show whether they look right.
