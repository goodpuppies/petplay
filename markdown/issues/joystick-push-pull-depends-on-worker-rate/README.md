# Joystick push/pull smoothness depends on webxr worker frame rate

Status: open (mitigated `690e72d`)
Track: native-overlays

## What happens

While pushing or pulling a grabbed display or UI panel with the controller thumbstick, the
world-space offset (`shiftCarryOffsetAlongRay` in `classes/environment/oneHandScale.ts:541`) is
integrated inside the `webxr` scene worker's `useFrame` loop (`classes/environment/grabbox.tsx:641`).
When `webxr` misses a display refresh tick (e.g. >13.9 ms at 72 Hz), `overlayRenderOwner` receives
a 2-frame gap between scene packets.

Commit `690e72d` mitigated this by passing `sceneAgeSeconds` into `NativePanelOverlayLayer.present`
and extrapolating the closed-loop spring target by `pushVelocity * sceneAgeSeconds`
(`classes/nativeOverlayPanels.ts:893-940`), which removes backward sawtooth pulls on missed packets.
However, start/stop transients, rapid stick speed reversals, and occasional heavy `webxr` stalls
can still leak through because the authoritative distance lives in the worker.

## Expected

Thumbstick push/pull should feel identical to native 1:1 hand carry at full HMD refresh rate with
zero visible stutter even if `webxr` drops frames or stalls.

## Potential directions

1. **Drive push/pull directly in `overlayRenderOwner` (or poll stick input at vsync)**: read the
   active grab hand's thumbstick axis in `overlayRenderOwner`'s vsync loop (same OpenVR input handle)
   and integrate the carried quad's ray-local offset directly at HMD vsync rate, reconciling back to
   `webxr` on release (the same way hand pose carry already works).
2. **Reduce `webxr` slow-frame stalls**: profile why `xrRafSlowFrameCount` climbs during carry
   (e.g. `webxr` serialization / GC / pointer raycasting while grabbing) so scene packets stay
   consistently under 13.9 ms at 72 Hz / 8.3 ms at 120 Hz.

## Notes / evidence

- Observed live on Windows 10 + RX 7900 XTX + Quest 2 @ 72 Hz (`overlay_renderer` steady 72 Hz,
  `dropped: false`, `gpuFinishMs: 0.9–2.6 ms`, while `webxr` logged `xrRafSlowFrameCount: 24572 / 57889`).
- Mitigations so far: `fef50de` (`shiftCarryOffsetAlongRay`), `2814c44` (vsync carry smoother),
  `2ed6811` (`pushVelocity`), `6dbfd46` (closed-loop `smoothCarriedPose`), `690e72d`
  (age-compensated target + detach during `pushVelocity`).
