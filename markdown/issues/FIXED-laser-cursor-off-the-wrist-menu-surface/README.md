# The laser and cursor dot do not line up with the wrist menu's surface

Status: fixed 2026-12-27 (`OverlayRayArbiter.placeCursors`, `carriedCursorPlane`); awaiting a check
in the headset

## What happens

Pointing at the wrist menu, the dot and the laser's end float in front of the menu or sink behind
it while either hand moves. Not on the Settings window or displays, which stand still.

Since the wrist menu moved to its own actor (`chromeUi`, 2026-12-08).

## Cause

The renderer's ray arbiter finds where the laser hits the menu. That hit plane went as `RAYFOCUS` to
`webxr`, into the laser's `renderProps.cursorPlane`, and back to the renderer in the next scene: a
world-space plane several frames old, and only sent again after 5 mm of movement. The menu itself is
attached to the controller, so the compositor always draws it at the hand's newest pose.

Two smaller errors on the same path:

- `chromeUi` tested the ray against a wrist pose one message older, itself only sent after 5 mm of
  movement, so the hovered button could differ from the one under the dot.
- In renderers that draw the laser in the scene (OpenXR, projection), a beam's length was corrected
  as if it had been placed on the current plane, not the old one.

## Fix

- `webxr` marks a laser on another actor's surface with `cursorSource`, and the renderer replaces
  its plane each frame with the hit it just found (`placeCursors`).
- Native overlays: the plane is moved to the hand's pose at this frame's photons, and the dot is
  attached to the hand that carries the menu, so the compositor moves both together.
- `webxr` sends the wrist poses before the ray, and every frame while the menu is pointed at.

## Not covered

Windows attached to a hand in `webxr` itself still use the plane from `webxr`, one scene old.
