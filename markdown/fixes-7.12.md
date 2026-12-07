# Fixes 7.12 — Polish, Interaction & Quality Pass

Track issues from live VR testing (2026-12-07), comparing PetPlay's day-to-day feel against
other overlays:

1. **Joystick bring-towards / move-away (push/pull) is buggy and jittery**
   - Pulling/pushing a grabbed display with the thumbstick feels uneven/jittery instead of smooth.
2. **Haptics are broken / inconsistent across UI**
   - Wrist menu triggers duplicate haptics (both the button container and the icon inside fire a haptic).
   - Keyboard is missing haptics on key hover/press.
   - Audit haptics against other overlays' clean pulse behavior.
3. **Cursor system looks bad and lacks smoothing**
   - Cursor has no visual smoothing on Windows and renders in a separate hacky quad instead of
     being composited cleanly inside the target surface (related to unifying overlay ownership into
     one process: `markdown/issues/display-overlays-bypass-central-presenter/README.md`).
4. **Shake-to-straighten gesture is too eager and snaps**
   - Triggers too easily during normal display repositioning and snaps instantaneously to the new
     orientation instead of smoothly animating into place.
5. **Wrist menu text is bugged (random size and aspect every time)**
   - Text in the wrist menu intermittently renders with random scale/aspect ratio.
6. **Keyboard key hover animation feels delayed and glitchy**
   - Abruptly turning yellow on hover feels laggy and harsh due to the sudden high-contrast swap.
7. **Keyboard visual design needs a rethink**
   - Current layout/styling feels weak and too visually derivative of other overlays; needs its own
     cohesive PetPlay design language.
8. **Unfinished hand tracking should be disabled by default**
   - Current SteamVR hand-tracking implementation is incomplete and buggy; disable it by default
     (keep behind an explicit opt-in flag/setting) so users don't hit broken interactions.
9. **General polish & state-transition smoothness vs other overlays**
   - Eliminate harsh state snaps, micro-stutters, and small low-quality visual/interaction rough
     edges across the board.
