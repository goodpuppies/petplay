# stageforge builds trace records for every message with nothing listening

Status: open
Track: stability-performance

## What happens

Each message calls `routeLog.trace` two or three times, with a new object each time, also when no log
sink takes that level: `submodules/stageforge/src/lib/PostMan.ts:582`, `shared.ts:228` and
`shared.ts:255`, `PostalService.ts:1534`. That is about 2% of `webxr`'s CPU (2026-12-27).

## Expected

Tracing that is off costs one boolean check.

## Ideas

Check once whether the level is enabled and skip the call. Turning tracing on while PetPlay runs
should still work, so the check has to follow a change of the logging configuration.
