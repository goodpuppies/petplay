# Films

A film shows a feature from outside, with cameras that move: for a chat, a pull request, or anyone who
has not seen PetPlay. It is a script in `films/`, so it can be shot again after every change.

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
| `camera(name, { fovYDeg })` | A [Klipp](https://pmndrs.github.io/klipp/docs/) camera. Give it a Body and an Aim |
| `show(name, seconds)` | Moves the picture to that camera, or cuts to it without `seconds` |
| `target(() => position)` | Something for a camera to follow or look at |
| `during(seconds, (t) => ...)` | Runs every frame; how hands and things are moved |
| `addPerson({ id, color, devices })` | Someone else's headset and controllers |
| `startApp(dir)`, `startCopy(dir, app, name)` | A scene app, and the same app as another person has it |

What is filmed is the real feature: the hands are synthetic input, and the other person is a second
participant of the app. `films/dummy-screen` is a screen with nothing private on it.

What helps:

- A narrow lens from further away (`fovYDeg` 20 to 30) keeps people and things together.
- Move hands with `ease`, and leave half a second before and after what matters.
- Light marks need something dark behind them.

## What it can and cannot show

Each film runs on a silent, offline instance of its own, as [`look`](look.md) does, without your music,
notifications, mods or desktop. It films in real time, so a very busy machine can miss frames; it says
so. PetPlay's own sounds are in it, but not yet those of scene apps.

UI is drawn back to front by whole panels. From close by and to the side, a mark in front of a screen
can end up behind it.

## How it works

`utils/look/film.ts` runs the script and Klipp inside `webxr` and sends the camera to the hidden
desktop view, which places each video frame by its own time (`classes/environment/cameraTrack.ts`).
Apps reach that view through the playtests' stand-in for the renderer (`tests/playtest/lib/arbiterRig.ts`).
