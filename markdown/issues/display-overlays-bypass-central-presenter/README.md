# Display overlays bypass `overlayRenderOwner` and duplicate pose/carry tracking across processes

Status: open
Track: rendering

## What happens

PetPlay currently runs four separate OpenVR overlay-owning OS processes, each calling
`IVROverlay.SetOverlayTransform*` on its own overlay handles:

1. `petplay/overlayRenderOwner.ts` — UI panels, keyboard, settings, wrist menu, grabbox chrome
2. `petplay/displayOverlayHost.ts` — local monitor displays
3. `petplay/localWindowOverlay.ts` — local window displays
4. `petplay/remoteMediaOverlay.ts` / `petplay/remoteMediaWindows.ts` — remote / household / peer displays

Because OpenVR restricts `SetOverlayTransform*` to the process that created an overlay handle,
every pose feature added to `GrabBox` or `TrackedOriginGroup` (vsync-paced `CarrySmoother`,
`FOLLOWRELEASE` freeze-at-shown-pose + landing handback, `playspaceFrame` anchoring, `world-origin`
motion interpolation) had to be re-implemented per overlay host. As a stopgap, monitor, window, and
remote display hosts now share `classes/overlayPoseDriver.ts` (added 2026-12-04), but they still run
independent OpenVR pacing loops and remain split from `overlayRenderOwner`'s unified scene/anchor
pipeline (`classes/overlayRenderTracking.ts` + `classes/nativeOverlayPanels.ts`).

## Expected

One process — `petplay/overlayRenderOwner.ts` — owns every OpenVR overlay handle in PetPlay
(UI quads, monitor displays, local window displays, remote media feeds, and any future
`GrabBox`-wrapped interactable object). Display producers only publish shared GPU texture handles
(DMA-BUF on Linux, DXGI shared handles on Windows) and metadata, while `GrabBox` and
`TrackedOriginGroup` drive all poses through a single `resolveRenderAnchors` + `CarrySmoother` +
`playspaceFrame` + `world-origin` vsync loop with zero cross-process drift.

## Notes / evidence

- `petplay/overlayRenderOwner.ts:1682-1696` already supports zero-copy DMA-BUF/DXGI shared handles
  for native UI quads (`NativePanelOverlayLayer`).
- `petplay/displayOverlayHost.ts` already imports DMA-BUF frames on Linux (`classes/glDmabufTexture.ts`)
  and `petplay/remoteMediaOverlay.ts` / `petplay/remoteMediaWindows.ts` already decode on GPU.
- Moving display quad ownership into `overlayRenderOwner` would also eliminate:
  - Separate OpenVR client runtimes in `localWindowOverlay` and `remoteMediaOverlay`
  - Cross-process `FOLLOWRELEASE` / `FOLLOWRELEASED` coordination across multiple display hosts
  - Any future drift between how a `GrabBox` moves a display vs. a keyboard/UI/3D object
- Short-term unification (2026-12-04): `classes/overlayPoseDriver.ts` now unifies carry smoothing,
  `FOLLOWRELEASE`, and `playspaceFrame` across `displayOverlayHost.ts`, `localWindowOverlay.ts`,
  and `classes/remoteDisplayBinding.ts` (`remoteMediaOverlay.ts`).
- Central presenter foundation (2026-12-07):
  - `classes/openVrNativeOverlays.ts` now supports direct `TextureType_DXGISharedHandle`
    submission (`dxgiSharedHandle`), per-quad `textureBounds` (`SetOverlayTextureBounds`), and
    `curvature` (`SetOverlayCurvature`).
  - `classes/renderProps.ts` + `classes/nativeOverlayPanels.ts` now support
    `overlayRole: "display"` quads backed by producer-published shared handles
    (`ExternalDisplayTexture`).
  - `petplay/overlayRenderOwner.ts` now exposes `PUBLISH_DISPLAY_TEXTURE` and
    `REMOVE_DISPLAY_TEXTURE` actor messages so display producers (`displayOverlayHost`,
    `localWindowOverlay`, `remoteMediaOverlay`) can hand off shared GPU handles and retire their
    own SteamVR overlay handles incrementally.
