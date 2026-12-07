# Fixes 7.12 — Polish, Interaction & Quality Pass

Track issues from live VR testing (2026-12-07), comparing PetPlay's day-to-day feel against
other overlays:

1. **[Fixed — follow-up issue filed] Joystick bring-towards / move-away (push/pull) is buggy and jittery**
   - Shifted `follow.latched` directly along the ray (`shiftCarryOffsetAlongRay`) and added
     age-compensated closed-loop vsync carry integration (`smoothCarriedPose`) in
     `overlayRenderOwner` for both displays and UI panels.
   - Follow-up for driving push/pull directly from vsync stick input:
     `markdown/issues/joystick-push-pull-depends-on-worker-rate/README.md`.
2. **[Fixed — verify in VR] Haptics are broken / inconsistent across UI**
   - Wrist menu no longer triggers duplicate haptics when crossing from a button onto its child
     icon/label (`Text`/`Icon` default to `pointerEvents="none"`, and `useHoverHandlers` stops
     propagation and guards re-entry).
   - Keyboard keys now trigger hover and press haptics (`InteractiveKeyCap`).
   - Audit haptics against other overlays' clean pulse behavior.
3. **[Fixed] Cursor system looks bad and lacks smoothing**
   - Enabled Windows mouse smoothing (`createSmoothedDisplayMouseSink`), added adjustable
     `cursorSmoothing` in Settings, moved beam + dot onto a shared vsync smoothed ray with exact
     ray-plane placement, faded the laser tip cleanly outside the dot rim, upgraded the dot texture
     to 128×128 with an anti-aliasing margin and world-stable non-rotating basis, and unified
     Windows DXGI desktop display quads into `overlayRenderOwner`.
4. **[Fixed — verify in VR] Shake-to-straighten gesture is too eager and snaps**
   - Raised `DEFAULT_SHAKE` thresholds (`minStroke: 0.08`, `reversals: 4`, `windowMs: 750`,
     `cooldownMs: 1500`) and smoothly ease-out `faceViewer` over 200 ms instead of snapping.
5. **[Fixed — verify in VR] Wrist menu text is bugged (random size and aspect every time)**
   - Synchronized font loading with `Content` sizing/bounding-box updates in `ui/text.tsx` and
     disabled `keepAspectRatio` so Yoga no longer fights dynamic text metrics.
6. **[Fixed] Keyboard key hover & press animation**
   - Replaced the abrupt yellow accent flip on hover with a subtle lifted grey/border highlight
     (`KEYBOARD_THEME.hovered`), set `pointerEvents="none"` on inner keycap legends, smoothly faded
     the yellow press highlight along the 200 ms release curve, and restored real 3D binocular
     keycap relief/depression via off-axis stereo OpenVR UI quads (`stereoOverlay: true`).
7. **Keyboard visual design needs a rethink**
   - Current layout/styling feels weak and too visually derivative of other overlays; needs its own
     cohesive PetPlay design language.
8. **[Fixed — verify in VR] Unfinished hand tracking should be disabled by default**
   - Added `handTracking` setting (default `false`; opt-in via setting or `PETPLAY_HAND_TRACKING=1`)
     gating `DirectOpenVrInputSource.sampleHandSkeleton`.
9. **General polish & state-transition smoothness vs other overlays**
   - Eliminate harsh state snaps, micro-stutters, and small low-quality visual/interaction rough
     edges across the board.
