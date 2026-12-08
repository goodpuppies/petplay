# Linux display-attached keyboard has ~7 mm 1-frame settle on fast release

Status: open
Track: overlay-renderer

## What happens

When swinging a Linux desktop display rapidly (`~40 mm/frame`) with an attached child keyboard (`stereoOverlay: true`) and releasing the grab, the keyboard shows a small `~7 mm` 1-frame settle right after the display stops.

## Expected

Displays and their attached child UI/keyboard overlays stop on the exact same vsync with `0 mm` relative slip, as on Windows DXGI (`v0.0.61`).

## Repro

1. On Linux, attach the keyboard to a desktop display (`displayOverlayHost`).
2. Squeeze-grab the display, swing quickly (`~30–40 mm/frame`), and release.
3. Inspect `overlay_renderer` `GETCARRYTRACE`:
   ```
   f: 27407 (carried)  dMm: 41.34
   f: 27408 (freeze)   dMm: 40.91  <- overlay_renderer froze on FOLLOWRELEASE
   f: 27409 (align)    dMm:  7.08  <- FOLLOWFREEZEUPDATE from displayOverlayHost
   f: 27411 (landed)   dMm:  0.00
   ```

## Notes / evidence

- `displayOverlayHost` (`petplay/displayOverlayHost.ts`) and `overlayRenderOwner` (`petplay/overlayRenderOwner.ts`) run separate `CarrySmoother` instances in separate OS processes at slightly different vsync phases (~3.5 ms vs ~6 ms).
- `FOLLOWFREEZEUPDATE` (`37a8c0d`, `petplay/webxr.ts:1524`, `petplay/overlayRenderOwner.ts:328`) reduced the mismatch from a 14–25 mm delayed snap to a 7 mm next-frame settle (`0.00 mm` on landing).
- Root fix: unify Linux DMA-BUF display presentation into `overlayRenderOwner` (matching Windows DXGI `PUBLISH_DISPLAY_TEXTURE` in `v0.0.61`) so displays and attached UI/keyboard share one `CarrySmoother` and one vsync loop.
