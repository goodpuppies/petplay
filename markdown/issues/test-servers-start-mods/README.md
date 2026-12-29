# Test servers start mods, and `overlay:perf` uses the real settings

Status: open
Track: agentic playtesting

## What happens

A test server should be offline, silent and without mods, because mods can reach the live VRChat
over OSC. Two tools do not ensure that:

- **`deno task playtest`** (`utils/playtest-run.ts:127`) starts from an empty settings file, and the
  default is `userMods: true` (`classes/settings.ts:174`). Each run logs `mod toaster started` and
  `mod vrc started`. Mods in the user's folder are covered by the same switch.
- **`deno task overlay:perf`** (`utils/overlay-perf.ts:212`) only replaces the layout path. Settings,
  mods and networking are the user's own. `--port` is not passed to the server it launches either,
  so it cannot run next to a live session on 3987.

Whether a playtest's `vrc` mod has ever reached a live VRChat was not checked.

## Expected

Both launch with scratch settings, `userMods: false` and networking off. Playtests that are about
mods (`mods`, `toaster`, `instance-menu`, `instance-menu-split`, ...) turn on only what they test.

## Notes / evidence

Writing `{"userMods": false}` to the run's `settings.json` before launch is enough for scripts that
do not test mods (done by hand on 2026-12-28 to check the CPU fixes).
