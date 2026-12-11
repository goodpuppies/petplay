# Modding PetPlay

A mod is a folder of TypeScript that PetPlay loads into itself. It imports PetPlay's own modules
the same way PetPlay's code does, so it can do anything PetPlay can. There is no separate mod
API. There is a small handle for the things PetPlay has to know about: pages in its settings
window, code inside other parts of PetPlay, and cleanup when the mod is turned off.

Mods are a prototype. The handle is small and meant to stay. Anything a mod imports from
PetPlay's own code can change between releases, so a mod may need updating after one.

**A mod runs with PetPlay's full permissions.** It can read and write your files, open network
connections and run programs. Install only mods you trust, as you would any program.

## Try the example mod

`mods/example/` in the repository is a complete mod. It adds a settings page, shows a toast,
prefixes every toast's title with `[example]` and runs an actor of its own. To try it:

1. Copy the `mods/example/` folder into your user mods folder:
   - Linux: `~/.config/petplay/mods/` (or `$XDG_CONFIG_HOME/petplay/mods/`)
   - Windows: `%APPDATA%\PetPlay\mods\`
2. In PetPlay, open **Settings → Mods** and turn on **User Mods**. PetPlay loads only its
   built-in mods until you do.
3. "Example" is now listed and on, and an **Example** page is in the sidebar. If you copied the
   folder while PetPlay was running, press RESCAN first.

Turning it off in Settings → Mods undoes everything it did: its page leaves, the toast prefix
stops and its actor stops.

## The folder

```
my-mod/
  mod.json      name, description and the entry module
  mod.ts        the entry: runs when the mod starts
  …             anything else it imports
```

The folder name is the mod's id. `mod.json` holds only metadata and the entry:

```json
{
  "name": "My Mod",
  "description": "What it does, shown in Settings → Mods",
  "main": "mod.ts"
}
```

`main` must be a file inside the folder.

## The entry module

`main` runs in the mod's own actor (a worker). Its default export is called once with the mod's
handle, `Mod` (`classes/mods/mod.ts`):

```ts
import type { Mod } from "@petplay/classes/mods/mod.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";

export default async function start(mod: Mod) {
  await mod.shell.addSettingsPage({
    id: "my-mod",
    label: "My Mod",
    icon: "tune",
    page: new URL("./page.tsx", import.meta.url),
  });
  await mod.loadInto("webxr", new URL("./inScene.ts", import.meta.url));
  await PostMan.create(new URL("./worker.ts", import.meta.url));
  return () => {
    // Optional: runs when the mod is turned off.
  };
}
```

What the handle offers:

| Call | What it does |
|---|---|
| `mod.shell.addSettingsPage(spec)` | Adds a page to the settings window's sidebar. `page` is a module whose default export is a React component with props `{ showGuides, active }`. It is imported in the worker that draws the settings window, so keep it to UI code. `after` places it after another category. |
| `mod.loadInto(actor, url)` | Runs a module inside another actor's worker, by the actor's name. Its default export is called there and may return a cleanup. Today `webxr` (the scene) accepts mod code. |
| `PostMan.create(url)` | Not part of the handle: stageforge's own call. An actor created from the mod's code belongs to the mod and stops with it. |
| `mod.id`, `mod.dir` | The mod's id and its folder as a `file:` URL. |

## A settings page

A page is built from the same parts as PetPlay's own pages
(`classes/environment/ui/settingsControls.tsx`), so it looks like them:

```tsx
import React from "react";
import {
  Buttons,
  SettingCell,
  SettingsPage,
  Slider,
  ToggleSetting,
} from "@petplay/classes/environment/ui/settingsControls.tsx";

export default function Page({ showGuides }: { showGuides: boolean; active: boolean }) {
  return (
    <SettingsPage showGuides={showGuides}>
      <ToggleSetting row={0} title="Glow" hint="Makes it glow" value={on} onChange={setOn} />
      <SettingCell row={1} title="Brightness" hint="How bright the glow is">
        <Slider value={level} min={0} max={1} step={0.1} format={(v) => `${v * 10}`} onChange={setLevel} />
      </SettingCell>
      <SettingCell row={2} title="Reset" hint="Back to the defaults" controlCols={2}>
        <Buttons buttons={[{ label: "RESET", onClick: reset }]} />
      </SettingCell>
    </SettingsPage>
  );
}
```

`SettingsPage` is a fixed grid of 2 columns and 6 rows. A `SettingCell` takes a `row`, and
`span={1}` with `col` 0 or 1 for half width. Its title and one-line hint go on the left (text is
cut to fit, so keep hints short) and its control fills `controlCols` columns on the right, out of
5 per page column. The controls are `ToggleSetting` (the whole tile is the switch), `Choice`,
`Slider`, `StepSlider`, `Buttons`, `Cycler`, `Badge` and `Value`. The default font draws ASCII
only: `…`, `·`, `°` and the like are drawn as ASCII stand-ins.

## Importing PetPlay

Import PetPlay's modules with the `@petplay/` prefix, followed by the path in the repository:

```ts
import { getSetting } from "@petplay/classes/settings.ts";
import { pushToast } from "@petplay/classes/environment/toastStore.ts";
```

This works the same from a source checkout and from a release build. You get the same module
instances PetPlay uses, so state is shared: a toast pushed from a mod appears in the headset.
`react`, `three` and the packages PetPlay maps by name can be imported bare (`import React from
"react"`). A mod can import only what PetPlay itself includes: a release build cannot add an npm
package PetPlay does not use. TypeScript and TSX work without a build step.

## Changing PetPlay's behaviour

Code loaded with `mod.loadInto` can hook PetPlay's functions with `patch`
(`classes/mods/patch.ts`):

```ts
import { patch } from "@petplay/classes/mods/patch.ts";

export default () =>
  patch(import.meta.resolve("@petplay/classes/environment/toastStore.ts"), "pushToast", {
    before: (call) => {
      call.args[0] = { ...call.args[0], title: `[mine] ${call.args[0].title}` };
    },
  });
```

`before` can change the arguments, `after` the result, and `replace` the whole call. Methods are
named `"Class.method"`. `patch` returns its own removal, so returning it as the cleanup removes
the hook when the mod is turned off. Patch only what runs in the worker your code was loaded into.

## Actors and messages

PetPlay is a set of actors exchanging messages (stageforge). A mod's actors can message
PetPlay's by name (`PostMan.find("webxr")`), and `docs/ARCHITECTURE.md` lists the actors and
what they accept. One rule catches everyone: **a handler that a caller awaits must return a
value**. Stageforge sends no reply for `undefined`, and the caller waits forever.

## Turning a mod off

Turning a mod off stops its actor, and that undoes the mod. PetPlay keeps no record of what the
mod did:
- its actors stop with it;
- its settings pages leave the sidebar;
- every module it loaded into another actor runs its cleanup;
- the function `start` returned runs.

Write each cleanup so that turning the mod off leaves PetPlay as it found it.

## When something goes wrong

- A mod that fails to start, such as a missing import or a throw in `start`, is undone and left
  off. **Settings → Mods** shows "Not running" and the reason. Turn it off and on to try again.
- A mod actor's uncaught errors are logged, and the actor keeps running.
- PetPlay's log (`~/.local/state/petplay/logs/` on Linux, `%LOCALAPPDATA%\PetPlay\logs` on
  Windows) has the full error.

## Changing a mod while PetPlay runs

After editing a mod's files, turn it off and on in Settings → Mods to load the new code. A new
folder appears after **RESCAN**. With the agent control plane on (`--agent-repl`), a mod can also
be loaded from any folder without copying it:

```bash
curl -s localhost:3987/message -H 'content-type: application/json' \
  -d '{"target":"modManager","type":"LOADMOD","payload":{"dir":"file:///path/to/my-mod/"},"reply":true}'
```

`UNLOADMOD {"id":"my-mod"}` stops it again.

## Changing a built-in mod

PetPlay's own VRChat support is a built-in mod (`mods/vrc/`). A user mod with the same id
replaces it. To change it, copy its folder into your user mods folder and edit the copy.

## More

- The design and what is planned: `markdown/petplay-modloader/README.md`.
- The handle's types: `classes/mods/mod.ts`.
- How PetPlay checks that a mod works in a release build: `utils/compiled-smoke.ts`.
