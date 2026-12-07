# Fixes 7.12 — Polish, Interaction & Quality Pass

Track issues from live VR testing (2026-12-07), comparing PetPlay's day-to-day feel against
other overlays:

1. **[Fixed — verify in VR] Joystick bring-towards / move-away (push/pull) is buggy and jittery**
   - Pulling/pushing a grabbed display with the thumbstick felt uneven/jittery because
     `latchCarryOffset` re-measured `pose⁻¹ × latchWorld` every worker frame while the stick moved
     and `OverlayPoseDriver` applied `entry.local` unsmoothed. Now shifts `follow.latched` directly
     along the ray (`shiftCarryOffsetAlongRay`) and smooths `entry.local` at native vsync rate.
2. **[Fixed — verify in VR] Haptics are broken / inconsistent across UI**
   - Wrist menu no longer triggers duplicate haptics when crossing from a button onto its child
     icon/label (`Text`/`Icon` default to `pointerEvents="none"`, and `useHoverHandlers` stops
     propagation and guards re-entry).
   - Keyboard keys now trigger hover and press haptics (`InteractiveKeyCap`).
   - Audit haptics against other overlays' clean pulse behavior.
3. **Cursor system looks bad and lacks smoothing**
   - Cursor has no visual smoothing on Windows and renders in a separate hacky quad instead of
     being composited cleanly inside the target surface (related to unifying overlay ownership into
     one process: `markdown/issues/display-overlays-bypass-central-presenter/README.md`).
4. **[Fixed — verify in VR] Shake-to-straighten gesture is too eager and snaps**
   - Raised `DEFAULT_SHAKE` thresholds (`minStroke: 0.08`, `reversals: 4`, `windowMs: 750`,
     `cooldownMs: 1500`) and smoothly ease-out `faceViewer` over 200 ms instead of snapping.
5. **[Fixed — verify in VR] Wrist menu text is bugged (random size and aspect every time)**
   - Synchronized font loading with `Content` sizing/bounding-box updates in `ui/text.tsx` and
     disabled `keepAspectRatio` so Yoga no longer fights dynamic text metrics.
6. **[Fixed — verify in VR] Keyboard key hover animation feels delayed and glitchy**
   - Replaced the abrupt yellow accent flip on hover with a subtle lifted grey/border highlight
     (`KEYBOARD_THEME.hovered`) and set `pointerEvents="none"` on inner keycap legends so hover
     never flickers.
7. **Keyboard visual design needs a rethink**
   - Current layout/styling feels weak and too visually derivative of other overlays; needs its own
     cohesive PetPlay design language.
8. **[Fixed — verify in VR] Unfinished hand tracking should be disabled by default**
   - Added `handTracking` setting (default `false`; opt-in via setting or `PETPLAY_HAND_TRACKING=1`)
     gating `DirectOpenVrInputSource.sampleHandSkeleton`.
9. **General polish & state-transition smoothness vs other overlays**
   - Eliminate harsh state snaps, micro-stutters, and small low-quality visual/interaction rough
     edges across the board.
