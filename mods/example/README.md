# Example PetPlay Mod

A complete template mod showing all four PetPlay modding surfaces:

- **`mod.ts`** — entry point (`start(mod)`), runs in its own worker actor.
- **`exampleOverlay.tsx` + `inWebxr.ts`** — standalone, custom-styled floating VR `GrabBox` window with 3D Three.js meshes mounted via `sceneOverlays.set(...)`.
- **`examplePage.tsx`** — native Settings window tab via `mod.shell.addSettingsPage(...)`.
- **`exampleActor.ts`** — owned background Stageforge actor (`PostMan.create`).
- **`hookToasts.ts`** — Harmony-style `patch(...)` hook on PetPlay's `pushToast`.

## Using this as a template

1. Copy this folder anywhere (e.g. `../my-mod/`).
2. Update `tsconfig.json`'s `"extends"` path to point at your PetPlay checkout (`"../petplay/tsconfig.mod.json"`).
3. Register it with PetPlay without copying into `~/.config/petplay/mods/`:

   ```bash
   ./petplay --add-mod /path/to/my-mod/mod.json
   ```

See `docs/modding/README.md` for the full modding guide.
