# Hands Frame

Copies a picture of PetPlay's UI, with VRChat behind it, to the clipboard. Inspired by VRHandsFrame.

1. Bring your hands together in front of you and hold both grips. A frame appears between them.
   Pointing a laser at a window grabs the window instead, so point past it, or press the wrist tile
   first: then the frame is there without the grips, and pressing a grip puts it away.
2. Stretch the frame over what you want.
3. Pull either trigger. Letting go of a grip instead cancels.

The picture has PetPlay's UI without the lasers or the frame. Behind it is VRChat, from its window on
the desktop, which shows the middle of the left eye's view: past its edges, with the window
minimised, or in another game, the background is plain. A larger or squarer window shows more.
Overlays of other programs are not in the picture.
On Linux it needs `wl-clipboard` or `xclip`; without them the file is kept and a message says where.
On Windows with SteamVR, desktop screens are not in the picture.

`frame.ts` has the gesture and the geometry, `overlay.tsx` draws the frame in `webxr`, and `actor.ts`
asks the
renderer for the picture (`classes/scenePicture.ts`), puts it over the game (`gameWatch.ts`, `game.ts`)
and copies it.
