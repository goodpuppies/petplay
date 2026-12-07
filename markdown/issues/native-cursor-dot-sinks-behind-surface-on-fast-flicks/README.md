# Native cursor dot sinks behind the surface on fast flicks

Status: implemented 2026-12-07 (exact ray-plane placement in `NativePanelOverlayLayer.present`; awaiting live VR verification)

## What happens

In native overlay mode the laser's cursor dot is its own SteamVR quad, attached to the controller
at the worker's hit distance along the ray. That distance is a frame or two old against the
compositor's fresh controller pose. While the surface comes closer along the ray (pushing toward a
quad, or flicking quickly across one that is not square to the ray, e.g. downward over a display)
the stale distance is too long and for a frame the dot clips partly behind the display quad.

## Expected

The dot sits on the surface it marks at all times, without floating visibly in front of it.

## Mitigation in place

`HudPointerCursorModel` measures how fast the hit distance shrinks (smoothed,
`CURSOR_RATE_BLEND`) and pulls the dot back by that closing speed × `CURSOR_LEAD_SECONDS`
(80 ms), capped at `CURSOR_MAX_LEAD_SHARE` of the distance, on top of the 2 mm
`CURSOR_SURFACE_GAP`. Close enough for now; a hard flick can still dip it.

Tried and dropped: a constant 2%-of-distance gap. It helped less and made the dot feel floaty
when pushing toward an overlay.

## Proper fixes (not done)

- **Exact placement in the renderer.** The worker sends the hit plane (point + normal from
  pmndrs `intersection.normal`); `NativePanelOverlayLayer.present` (`classes/nativeOverlayPanels.ts`)
  re-derives the dot's distance along the ray from the fresh anchor pose against that plane,
  still device-attached so it stays on the beam. Only the compositor's own prediction remains.
- **SteamVR cursor.** `SetOverlayCursor` + `SetOverlayCursorPositionOverride(uv)` lets the
  compositor draw the dot on the target quad itself: no depth at all. Lags the beam tip slightly
  on flicks (UV from the worker), and untested on quads re-posed every vsync (smoothed carries).
- The display host's composited dot (`COMPOSITE_CURSOR` in `petplay/displayOverlayHost.ts`) is
  off: it doubled the native dot and only exists for desktop displays.
