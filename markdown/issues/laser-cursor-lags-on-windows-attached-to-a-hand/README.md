# The laser's cursor can lag on windows attached to a hand

Status: open (from reading the code; not seen or reported in the headset)
Track: decoupled renderer / worker

## What happens

[The wrist menu's fix](../FIXED-laser-cursor-off-the-wrist-menu-surface/README.md) covers surfaces of
other actors, where the renderer finds the hit itself. Windows drawn by `webxr` and attached to a
hand still use the plane `webxr` sent, which is one scene old, while the window is drawn at the hand's
newest pose. The dot and the laser's end can then sit slightly off the window while that hand moves.

## Expected

The dot stays on the window however the hand moves.

## Ideas

Send the plane relative to the hand that carries the window (`cursorAnchor`, as `placeCursors` in
`classes/overlayRayArbiter.ts` does), and let the renderer place it at the newest pose.

## Repro

Attach a window to one hand, point at it with the other, and move the carrying hand quickly.
