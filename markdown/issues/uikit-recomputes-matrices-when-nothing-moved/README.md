# uikit recomputes every component's matrix each frame, also when nothing moved

Status: open
Track: decoupled renderer / worker

## What happens

`Component.updateWorldMatrix` (`submodules/threewebxrwebgpudeno/submodules/uikit/packages/uikit/src/components/component.ts:363`)
runs `computeWorldToGlobalMatrix` for the root again for each component, every frame. In a
still scene (keyboard, a display, the wrist menu; `--novr`, 2026-12-27) that was 124 of the 709 ms
per second `webxr` was busy.

## Expected

A root that did not move costs next to nothing, and one that did computes its matrix once.

## Ideas

- Compute the root's matrix once per pass and share it with its components.
- Skip a component when neither the root's matrix nor its own `globalPanelMatrix` changed.
- Pointers and extraction read `matrixWorld`, and `updateWorldMatrix(true, false)` is also called
  outside the frame's pass, so a cached matrix must still notice a parent that moved in between. See
  [scene matrix freshness](../scene-matrix-freshness-is-recomputed-ad-hoc/README.md).
