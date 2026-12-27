# webxr builds scenes faster than the renderer draws them

Status: open
Track: decoupled renderer / worker

## What happens

`webxr` builds and sends scenes at the headset's rate, while the renderer draws at the game's. In a
live SteamVR session (2026-12-27, read-only, code from before that day's CPU fixes) the renderer
received about 54 scenes a second and drew about 29, so nearly half were built for nothing.

## Expected

`webxr` builds only scenes that will be drawn, without added latency.

## Ideas

- Let the renderer ask for the next scene, timed so it arrives just before it draws.
- Only the scene build can wait. Pointers, grabs and typing must keep the headset's rate.
- Building too late or skipping the wrong one shows as lag on dragged windows. Measure latency before
  and after (`tests/playtest/grablatency.ts`, `tests/playtest/laserlag.ts`), then check in the headset.
