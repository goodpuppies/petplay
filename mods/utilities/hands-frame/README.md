# Hands Frame

Takes a picture of PetPlay's UI, with VRChat behind it, to copy or save. Inspired by VRHandsFrame.

1. Touch your controllers together in front of you, then hold both grips, in either order. (With a
   gap between them, both grips resize a window as usual.) A frame appears between them, also when a
   laser is on a window; not while a hand already holds something, or a trigger is down. Or press
   the wrist tile: then the frame is there without the grips, and pressing a grip puts it away. How
   hard to squeeze is **Grab Threshold** in Settings, Mods, Hands Frame, on controllers that measure
   it, such as Index. VRChat gets no input while the controllers are nearly touching in front of
   you, so that it does not grab anything; the sticks still walk and turn.
2. Stretch the frame over what you want. The frame is level, however you tilt your head. To turn it,
   hold the left trigger: it then keeps its shape and turns with your hands, and stays turned when
   you let go. With **Snap to level** on in the settings, nearly level is level. On its side it is a
   tall frame, so the picture is upright.
3. Pull the right trigger. Letting go of both grips instead cancels; one hand keeps the frame. While
   the frame is faint it is too small, and the right trigger does nothing.

With **Zoom** above 100% in the settings, a picture has only the middle of the frame, larger. VRChat's
camera zooms its lens for that, and the thin lines divide what will be in its photo.

With **Take several pictures** on in the settings, the frame flashes and stays, and each pull of the
right trigger takes another picture. Let go of both grips and they are all shown beside each other.
They are copied and saved then too; of these, **Copy automatically** copies the last. VRChat's
camera needs a second or two for each photo: faster ones wait their turn, and are then of that
moment.

The frame flashes with a camera sound, turns into a dark window and shows the picture there once it
is taken. The window stays until you press **Close**. Hold **Close** to close all pictures. **Copy**
puts the picture on the clipboard; with **Copy automatically** on in Settings, Mods, Hands Frame,
that happens by itself. **Save** puts the picture in the `PetPlay` folder of your pictures; **Save
automatically** does that by itself, except for photos from VRChat's camera, which VRChat saves. The
**Exposure** slider makes the picture brighter or darker; **Copy** and **Save** then take it as you
see it, and a file that was already saved stays. With **Save automatically** on, copying a picture
with another exposure also saves it. QR, Data Matrix and Aztec codes in the picture are read on this
computer: a web link gets an **Open link** button, which opens it in the desktop's browser, and any
other text a **Copy text** button. The windows are gone when PetPlay closes or the mod reloads.

The picture has PetPlay's UI without the lasers or the frame. Behind it is VRChat, from its window
on the desktop, which shows the middle of the left eye's view: past its edges, with the window
minimised, or in another game, the background is plain. A larger or squarer window shows more.
Overlays of other programs are not in the picture. On Linux the clipboard needs `wl-clipboard` or
`xclip`; **Save** works without them. On Windows with SteamVR, desktop screens are not in the
picture.

**With VRChat's camera:** while that is open in Photo mode, VRChat takes the picture, and a small
camera is over the frame. Thin lines divide the frame in nine; they are as far away as the focus
(below), or 2 m, so that you do not see them double. VRChat's camera goes to your eyes, takes the
photo at its own resolution and is then left low on your right. Meanwhile, about a second, your
sticks would move the camera instead of you, so VRChat gets no input until it is done. The photo is
level however you held the camera; the picture in the window is turned if the frame was. The photo
has no PetPlay UI and not your own avatar. VRChat keeps the whole photo in its folder as usual; the
window has the part that was in the frame. It needs the VRChat mod, OSC on in VRChat, and an avatar
with the PetPlay GPS; without these PetPlay takes the picture. Programs cannot open VRChat's camera
(`mods/system/vrc/userCamera.ts`), but SteamVR can bind a button to it ("Open Camera").

**Focus of VRChat's camera:** set Focus to **Manual** in the camera's menu, which programs cannot
do. While you hold the frame, the right stick moves the focus nearer or further, and the left stick
changes the aperture: down blurs more. Once a stick was used, a green dot and ring are as far away
as what is sharp; the tube around it is as long as the photo is about sharp, and the iris over the
frame as open as the aperture. The photo is taken with these values, and VRChat's camera keeps them.
Under the frame are the focus distance and the depth of field, which is what is about sharp, in
VRChat's metres. **Focus offset** in the settings focuses the photo that far behind the dot: put the
dot on a face, and the whole head can be sharp. The dot then stays where you aim, and the ring and
the tube are that much further. Without using the sticks, its focus is left as it is.

`frame.ts` has the gesture and the geometry, `overlay.tsx` draws the frame in `webxr`, and
`actor.ts` asks the renderer for the picture (`classes/scenePicture.ts`), puts it over the game
(`gameWatch.ts`, `game.ts`) and copies it. `pictureWindows.tsx` shows it, `codes.ts` reads the
codes, `exposure.ts` changes the exposure, and `pictures.ts` has the files, `vrchatPhoto.ts` the zoom and the crop for VRChat's camera.
`flash.ts` has what is seen between the trigger and the picture. `shutter.wav` is [350d
shutter](https://freesound.org/people/xef6/sounds/61059/) by xef6, in the public domain (CC0), cut
from the MP3 preview there.
