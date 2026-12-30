# Marks on windows cannot rely on SteamVR's overlay order

Status: open (2026-12-29), worked around in `d9566c8`

## What happens

A mark such as the delete icon has to be in front of the window or object it is on, however that is
turned. In `overlayPresentMode: "native"` the window and the mark are separate SteamVR overlays, and
giving the mark a higher sort order did not put it in front: in the headset the icon was still cut off.

The workaround moves the delete icon toward the head by half the diagonal of what it marks, plus 1 cm
(`clearanceOf` in `classes/environment/grabbox.tsx`). No corner can reach past that. It is hacky:

- The icon floats up to about 9 cm in front of the middle of a window, 12 cm for a cube, so it looks a
  little larger and shifts against it when the head moves.
- It only suits small things. Half the diagonal of a normal window is far too much.
- The lock marks (`classes/environment/grabFeedback.tsx`, `classes/sceneActors/lockedMark.tsx`) sit on
  windows of any size and are still moved a fixed 5 cm, so a tilted window may cut them off.

## Expected

A mark is drawn in front of what it marks in every overlay mode, at any angle and size, for windows,
shared screens and 3D objects, while staying where it belongs.

## Notes / evidence

- `before.png`: the icon behind the settings window. `workaround.png`: six tilts with the workaround,
  with the sort order turned off. Both are from `deno task look`, which does not go through SteamVR.
- `6eb5bb3` added `sortOrder` for UI (`classes/renderProps.ts`). It works where PetPlay draws the
  picture itself. In native mode it is passed to `SetOverlaySortOrder`
  (`classes/openVrNativeOverlays.ts`), and the headset showed the icon cut off after a restart.
- Why is not known. `markdown/projection-overlay-re/README.md` ("Overlay draw order") found that SteamVR
  does order by sort order first, so check that before giving up on it: whether the icon's overlay
  really had the order set, whether the icon was still in the eye image, and whether the window
  covered it or its own texture was cut. `vrlab eye` shows SteamVR's output, but `vrlab` cannot run
  next to a live SteamVR session.
- Ideas:
  - Draw the window and its mark in the eye image while the mark is up, where PetPlay decides the order.
    Desktop screens need more: in native mode their picture is only in a SteamVR overlay.
  - Draw the mark into the window's own overlay. That does not cover 3D objects, or marks larger than
    the window.
