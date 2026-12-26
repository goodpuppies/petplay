# Videos of the scene

To see and hear a change without a headset, film it. The video has PetPlay's scene from the headset's
place and the sounds PetPlay plays, and nothing else of the machine. It needs `ffmpeg`.

```sh
# a playtest script, on a server of its own; the video is in the run's folder in logs/playtest/
deno task playtest hud-messages-demo --video
# whatever a running PetPlay shows
deno task client record --seconds=10 --path=petplay.mp4
```

Both take:

- `--background=<#rrggbb, picture or video>`: what is behind the scene, where the game would be;
- `--size=1920x1080`, `--fps=60`, `--fov=60` (vertical degrees);
- `--look=17,-11`: turns the camera, degrees right and up. With a small `--fov` it looks closer.

They say so when the machine was too slow to film every frame.

For something worth looking at again after each change, write a script in `tests/playtest/` that shows
it off at a watchable pace, like `hud-messages-demo.ts`. While it films, the test server stays
offline, so no friend's name ends up in the video.

`petplay/recording.ts` runs it: a hidden desktop view (`petplay/desktopView.ts`) films the scene
(`classes/environment/screenVideo.ts`), and `webxr` notes the sounds and mixes them afterwards
(`classes/environment/audioRecording.ts`).
