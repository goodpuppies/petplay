# The sharing test hangs when a message is lost during a hot reload

Status: fixed 2026-12-28 (`tests/actors/sceneActors.remote.test.ts` asks again)
Track: scene actors

## What happens

`tests/actors/sceneActors.remote.test.ts` sometimes fails at "a save reaches the copy", and then hangs
instead of ending, on a machine that is very busy (load 40 on 16 threads, several copies of the test and
a playtest at once): 2 of 3 runs on 2026-12-28, and 1 of 8 with less going on. On its own it passes.

A `STATUS` sent to the copy during `PostMan.replace` is not answered, neither with a reply nor an
error, so the test's 20 s request timeout uses up its whole 20 s wait. The hang after it is in
stopping the hubs.

## Expected

The test asks again, with a short timeout for each try, and always ends. Stageforge does not promise that a
message arrives, so an unanswered one is not a bug in it: whoever needs an answer asks again.

## Notes / evidence

It is older than shrinking apps away: the test as of `236d3e8` failed in the same way.

Likely cause, from reading and not yet proven: `PostalService.swap` removes the actor from the
registry before the new version is there. Meanwhile a message from another hub is dropped
(`Remote.ts`, `#receive`: `if (!this.host.isLocal(to)) return`), and a local one only logs "actor
not found for message relay".

For apps, [shared state](../../../docs/development/shared-state.md) does the confirming and resending.
