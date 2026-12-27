# Dragging one window encodes and sends the whole scene every frame

Status: open
Track: decoupled renderer / worker

## What happens

While a window is dragged, `webxr` costs about three times its idle frame (18.0 M user instructions
against 6.3 M, `--novr`, 2026-12-27). `publishRaythreeFrameToViews` (`petplay/webxr.ts:3032`) skips
a scene only when its fingerprint is unchanged. One moved window changes it, so all of the scene is
encoded and sent, about 72 KB a frame.

## Expected

The cost follows what changed: a dragged window sends its own transform, not the keyboard's text.

## Ideas

- Fingerprint and encode per surface, and send only the surfaces that changed. The decoder in the
  renderer keeps the others.
- `PetplaySceneStoreWriter` (`classes/sceneStoreWriter.ts`) already skips unchanged items for the
  scene stream. See whether the renderer can be fed from that store before writing a second scheme.
- A dropped packet must not leave the renderer with an old surface: tie it to the existing delivery
  credits (`view.credit`).

A large refactor. It is the biggest saving left; see
[the CPU baseline](../cpu-frame-cost-far-over-budget/README.md) and
[the older worker profile](../webxr-worker-saturates-when-the-scene-changes-every-frame/README.md).
