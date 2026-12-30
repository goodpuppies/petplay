# Looking at PetPlay while working on it

`deno task look` gives an agent a PetPlay of its own and pictures of anything in it, from any side,
without a headset and without touching the one you are using.

```sh
deno task look shot wrist                    # starts the instance if there is none (~3 s)
deno task look sheet window:settings         # six sides in one picture
deno task look list --texts                  # what there is to look at, and the words on it
deno task look do 'await t.clickWristMenu(WRIST_MAIN.settings)'
deno task look play toaster-demo --until=progress
deno task look down
```

Pictures go to `_scratch/look/<port>/shots/`, or `--path=`; the command prints where.
`deno task look help` has every option.

- **Targets:** `all`, `wrist`, `head`, `left`, `right`, `window:<id>`, `text:<words on it>` or a
  point. They are framed to fit.
- **Views** (`--from=`): `front`, `left`, `right`, `above`, `below`, `behind`, `corner`, degrees
  (`30,15`: right, up), a point, or `eye` for what the headset sees. `front` is the side a thing
  shows its user, so for `all` it is from behind them.
- **The test user** is a floating headset and controllers, with the hands lowered. `--no-user` leaves
  them out.
- **The wrist menu** is raised for pictures of it (`wrist`, or a text on it) and left out of others, so
  that it is never in the way; PetPlay itself still has it. `--wrist` keeps it in: use that for
  anything that opens near the hands. `eye` always shows it if the headset would. `t.clickWristMenu`
  raises it for the click and puts the hand back; after `t.faceWristMenu()` it stays up and in every
  picture until `t.lowerWristMenu()`.
- **Saved code** is hot-reloaded. The next command waits for it and prints what came of it, such as a
  failed type check, in which case the picture still shows the old code.
- **`do`** runs its code as a playtest step, with the same helpers as `tests/playtest/`.

## What it keeps out

The instance is offline and silent, has scratch settings and layout, and starts no mods unless asked
(`--mods=toaster --fresh`). It has no session bus either, so your notifications and the music you play
are not in its pictures, and its media buttons do not press yours. Do not turn on the `vrc` mod while
you are in VRChat: it looks for a running game.

Each port is an instance. Agents that work at the same time each take one, with `--port` or
`PETPLAY_LOOK_PORT`. `look` refuses a port with a PetPlay it did not start.

## How it works

`utils/look.ts` runs the server as a user service (`petplay-look-<port>`), so it outlives the command.
`utils/look/inScene.ts` runs in `webxr`, finds the target and works out the camera. The hidden desktop
view (`petplay/desktopView.ts`) stays open and draws the picture (`REQUESTCAPTURE` with a `camera`).
Except from `eye`, solid objects hide the UI behind them; the headset draws UI over everything.

For moving pictures from outside, see [Films](films.md); for what the headset sees, with its sounds,
[Videos of the scene](scene-video.md).
