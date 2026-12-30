# Films

A film shows a feature: for a chat, a pull request, or anyone who has not seen PetPlay. To show a
change, film it through the user's eyes, which is what a film does by itself; cameras that move
around the scene are for showing off. It is a script in `films/`, so it can be shot again after every change.

```sh
deno task look film locked-grab      # _scratch/look/films/locked-grab.mp4, and .png with moments from it
```

`--size=1280x720`, `--fps=30` and `--path=<file.mp4>` change the result. It needs `ffmpeg`. Look at the
`.png` first: it shows most mistakes in staging without watching anything.

## Writing one

[`films/locked-grab.ts`](../../films/locked-grab.ts) is the example. A film has two parts:

- **`setUp`** gets everything in place and is not filmed: apps, people, cameras.
- **`play`** is what happens, from the first frame to the last.

Both get a stage. It has everything a playtest step has (`t`, `frames`, `waitFor`, `expect`, ...; a
failed check fails the film), and:

| | |
| --- | --- |
| `look(() => position, seconds)` | Turns the user's head, and so the picture, to something |
| `camera(name, { fovYDeg })` | A [Klipp](https://pmndrs.github.io/klipp/docs/) camera. Give it a Body and an Aim |
| `show(name, seconds)` | Moves the picture to that camera, or cuts to it without `seconds`. `EYES` is the user's |
| `target(() => position)` | Something for a camera to follow or look at |
| `during(seconds, (t) => ...)` | Runs every frame; how hands and things are moved |
| `addPerson({ id, color, devices })` | Someone else's headset and controllers |
| `startApp(dir)`, `startCopy(dir, app, name)` | A scene app, and the same app as another person has it |

What is filmed is the real feature: the hands are synthetic input, and the other person is a second
participant of the app. `films/dummy-screen` is a screen with nothing private on it.

A camera outside:

```ts
const wide = stage.camera("wide", { fovYDeg: 24 });
wide.body = new FollowBody(target, { offset: [1.4, 0.5, 2.4] });
wide.aim = new HardLookAtAim(target);
stage.show("wide");
```

What helps:

- Through the eyes, keep hands within about 20 degrees of what the user looks at, or they are not in
  the picture.
- From outside, a narrow lens from further away (`fovYDeg` 20 to 30) keeps people and things together.
- Move hands with `ease`, and leave half a second before and after what matters.
- Light marks need something dark behind them.

## What it can and cannot show

Each film runs on a silent, offline instance of its own, as [`look`](look.md) does, without your music,
notifications, mods or desktop. PetPlay's own sounds are in it, but not yet those of scene apps.

UI is drawn back to front by whole panels, so of two that cross, one is in front of all of the other.
Marks with a `sortOrder` (`classes/renderProps.ts`), like the lock, are always in front.

## No missed frames

The instance's clock runs 4 times slower than real time, so there is 4 times as long to draw each
frame, and the video plays at normal speed. If a frame is missed even so, the film is shot again at
half that speed, down to 16 times slower. `--slow=8` starts slower. `utils/look/slowClock.ts` slows the
clocks and timers of every process and worker of the instance; native code keeps real time.

## How it works

`utils/look/film.ts` runs the script and Klipp inside `webxr` and sends the camera to the hidden
desktop view, which places each video frame by its own time (`classes/environment/cameraTrack.ts`).
Apps reach that view through the playtests' stand-in for the renderer (`tests/playtest/lib/arbiterRig.ts`).
