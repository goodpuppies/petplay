# Two hot reloads of webxr at once leave PetPlay without an overlay or mods

Status: open
Track: stability-performance

## What happens

On 2026-12-29 at 02:53:36 a merge changed a loaded mod (`mods/utilities/voice-typing`) and files of
`webxr` together, in the live session (`--watch-webxr`). Both watchers took it up:

- `[mod-hot]` (`classes/mods/modHotReload.ts`) reloaded `webxr` for the mod at 02:53:37;
- stageforge's `HotReload` reloaded the same `webxr` again; its `SNAPSHOT` timed out at 02:53:40,
  in the middle of the first reload, so nothing was restored.

`webxr` answered afterwards, but there was no `overlay_renderer`, no chrome or settings UI, and no
mod had started again. Nothing reported it. A restart brought everything back.

## Expected

One reload of an actor at a time, and one for changes that arrive together. A reload whose snapshot
fails should not go ahead with an empty one.

## Notes

The same merge into a `deno task look` instance (`--novr`) came through: its first reload is done
sooner. `PostalService.swap` has no guard against a second swap of the same actor.

## Also seen: three VRChat links (2026-12-30 23:41)

7008416 changed `oscLink.ts` (vrc mod, "restarting mod vrc") and files of hands-frame ("reloading
webxr") in one save. Afterwards three `vrchatLink` actors ran at once, each with its own sockets and
its own mDNS name (UDP 39157, 47374 and 59729), and VRChat sent none of them anything: `packets` 0,
`httpRequests` 0, also after they advertised again at 75 s. Log:
`logs/petplay-2026-12-30T19-36-11-021Z.log` from 23:41:25. Voice Typing no longer depends on those
packets to mute; the origin and everything else that listens to VRChat still does.
