# Modding PetPlay

PetPlay mods are plain TypeScript/TSX folders loaded directly into PetPlay's runtime — **no build
step, no restrictive sandbox API, and no Deno installation required on your machine**. PetPlay
bundles its own runtime, so you can develop mods with Node, Bun, Deno, or any TypeScript-aware
editor. A mod imports the exact same React, Three.js, uikit, OSC, and actor modules that PetPlay
itself uses, so it can build anything from a single settings toggle to a custom-styled floating VR
app, a 3D hologram, or a bridge to an external companion tool.

> **Security & stability:** Mods run with PetPlay's full permissions (filesystem, network,
> subprocesses). Only load mods you trust. The small `Mod` handle (`classes/mods/mod.ts`) is meant
> to stay stable, while internal `@petplay/` modules may change between releases.
>
> **Tip — keep the PetPlay source checkout handy:** Because mods import PetPlay's own modules
> directly instead of a separate wrapper API, having a local clone of PetPlay alongside your mod is
> strongly recommended so you (or your coding agent) can inspect component props, actors, and types
> directly.

---

## Quick start

A mod is any folder containing a `mod.json` and an entry module:

```text
my-mod/
  mod.json        # name, description, and entry file
  mod.ts          # default-exported start(mod) function
  overlay.tsx     # optional UI / 3D components or actors
```

**`mod.json`** (the folder name becomes the mod's ID):

```json
{
  "name": "My Mod",
  "description": "What it does, shown in Settings -> Mods",
  "main": "mod.ts"
}
```

**`mod.ts`** runs in the mod's own worker actor and receives a `Mod` handle:

```ts
import type { Mod } from "@petplay/classes/mods/mod.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";

export default async function start(mod: Mod) {
  // Optional: start a background worker actor owned by this mod.
  await PostMan.create(new URL("./worker.ts", import.meta.url));

  // Optional: run code inside PetPlay's `webxr` scene worker (custom 3D UI, overlays, patches).
  await mod.loadInto("webxr", new URL("./inScene.tsx", import.meta.url));

  // Optional: add a 1x1 button tile on the wrist menu (extends vertically in rows of 4).
  await mod.shell.addWristButton({
    id: mod.id,
    icon: "layers",
    tooltip: "My Mod",
    target: "my_mod_actor",
    type: "TOGGLE",
  });

  // Optional: a button on the VR keyboard. Your actor gets `BUTTON` with `{ id, pressed }` when it
  // is pressed and again when it is let go.
  await mod.shell.addKeyboardButton({
    id: mod.id,
    icon: "add",
    tooltip: "My Mod",
    target: "my_mod_actor",
    type: "BUTTON",
  });

  // Optional: a wrist tile that runs this folder's `actor.tsx` as an app in the scene and shares it
  // with trusted people in the instance (docs/development/scene-actors.md).
  await mod.addApp({ icon: "add", tooltip: "My App" });

  // Optional: add a native tab to PetPlay's Settings window.
  await mod.shell.addSettingsPage({
    id: mod.id,
    label: "My Mod",
    icon: "tune",
    page: new URL("./settingsPage.tsx", import.meta.url),
  });

  // Optional cleanup function called when the mod is turned off or unloaded.
  return () => {};
}
```

Load it directly from your working directory without copying files:

```bash
./petplay --add-mod /path/to/my-mod/mod.json
```

If PetPlay is already running, it loads immediately; otherwise it loads on next start. See
`mods/utilities/example/` in the repository for a working reference mod.

---

## Building UI in VR

Mods have two complementary ways to put UI in front of the user:

### Everything goes in a `GrabBox`

Put everything a user can pick up, window or 3D object, inside a `GrabBox`
(`@petplay/classes/environment/grabbox.tsx`). It gives you what people expect of anything in
PetPlay:

- **Grab:** by hand or laser, with one hand or two, and thumbstick push and pull.
- **Resize:** with two hands, and with the trigger of the hand that holds it when
  `manipulationOptions` has `triggerResize`. At most 8 m.
- **Laser:** the nearest window takes it, so yours needs nothing to work in front of others.
  `pointerEventsOrder` only picks between parts of the same box.
- **Shrink to delete:** below 10 cm it shows the red delete sign, and letting go calls your
  `onDismiss`, where you close or remove it. Without one the box cannot be deleted, which is right
  for controls that have to stay, like PetPlay's wrist menu. This gesture is meant to become
  "minimize", so do not make it destroy anything that cannot be opened again. Make the box at least
  13 cm along its longest side, or any resize counts as shrinking it away.

[Shared objects](../development/scene-actors.md#shared-objects) are in one already.

### 1. Standalone floating UI & 3D overlays (`sceneOverlays`)

Mods do **not** have to live inside PetPlay's Settings window or match PetPlay's visual style.
Load a module into `webxr` via `mod.loadInto("webxr", ...)` and register any React Three Fiber
component into `sceneOverlays`:

```tsx
// inScene.tsx
import { sceneOverlays } from "@petplay/classes/mods/contributions.ts";
import { MyFloatingPanel } from "./myFloatingPanel.tsx";

export default function inScene() {
  // Returning the unsubscribe function automatically removes the overlay on unload.
  return sceneOverlays.set({ id: "my-mod", Component: MyFloatingPanel });
}
```

Inside `MyFloatingPanel`, you have full React Three Fiber, Three.js, and uikit access — you can
render custom meshes, shaders, wrist gadgets, or a grabbable, gaze-placed floating window in any
theme you like using PetPlay's `GrabBox` and `placeInFrontOfGaze`:

```tsx
// myFloatingPanel.tsx
import React, { useEffect, useRef, useState } from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useThree } from "@react-three/fiber/webgpu";
import { Container } from "@petplay/submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { GrabBox } from "@petplay/classes/environment/grabbox.tsx";
import { placeInFrontOfGaze } from "@petplay/classes/environment/gazePlacement.ts";
import { Text } from "@petplay/classes/environment/ui/text.tsx";

const PIXEL_SIZE = 0.00084;
const W = 600;
const H = 360;

export function MyFloatingPanel() {
  const [open, setOpen] = useState(true);
  const groupRef = useRef<THREE.Group>(null);
  const camera = useThree((s) => s.camera);

  useEffect(() => {
    const node = groupRef.current;
    if (!node) return;
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    camera.getWorldPosition(pos);
    camera.getWorldQuaternion(quat);
    placeInFrontOfGaze(pos, quat, 1.0, -0.04, node.position, node.quaternion);
    node.updateMatrixWorld(true);
  }, [camera]);

  if (!open) return null;
  return (
    <group ref={groupRef} userData={{ blockGameInput: true }}>
      <GrabBox
        manipulationTargetRef={groupRef}
        width={W * PIXEL_SIZE}
        height={H * PIXEL_SIZE}
        depth={0.024}
        shellRayPickable={false}
        manipulationOptions={{ triggerResize: { carryWithController: true } }}
        onDismiss={() => setOpen(false)}
        grabFilter={(e) => e.pointerType !== "ray" && e.pointerType !== "poker"}
      >
        <group
          userData={{ bridge: { kind: "skip" } }}
          {...({ pointerEventsType: { deny: "grab" } } as Record<string, unknown>)}
        >
          <Container
            pixelSize={PIXEL_SIZE}
            width={W}
            height={H}
            padding={24}
            borderRadius={16}
            backgroundColor="#f5ede0"
            backgroundOpacity={1}
            borderWidth={2}
            borderColor="#c8963e"
          >
            <Text color="#26162d" fontSize={22}>Hello from a custom VR window</Text>
          </Container>
        </group>
      </GrabBox>
    </group>
  );
}
```

### 2. Adding a Settings page (`mod.shell.addSettingsPage`)

If your mod just needs configuration controls that blend into PetPlay's Settings window, pass a
page module to `mod.shell.addSettingsPage({ id, label, icon, after?, page })`. The page is
imported in whichever worker renders Settings (`webxr` on desktop, `settingsUi` in VR) and uses
`classes/environment/ui/settingsControls.tsx`:

```tsx
import React, { useState } from "react";
import {
  Buttons,
  SettingCell,
  SettingsPage,
  Slider,
  ToggleSetting,
} from "@petplay/classes/environment/ui/settingsControls.tsx";

export default function MySettingsPage({ showGuides }: { showGuides: boolean; active: boolean }) {
  const [on, setOn] = useState(false);
  const [level, setLevel] = useState(0.5);
  return (
    <SettingsPage showGuides={showGuides}>
      <ToggleSetting row={0} title="Enable" hint="Turns the feature on" value={on} onChange={setOn} />
      <SettingCell row={1} title="Strength" hint="Adjust intensity">
        <Slider value={level} min={0} max={1} step={0.1} format={(v) => `${Math.round(v * 100)}%`} onChange={setLevel} />
      </SettingCell>
      <SettingCell row={2} title="Action" hint="One-shot button" controlCols={2}>
        <Buttons buttons={[{ label: "RESET", onClick: () => setLevel(0.5) }]} />
      </SettingCell>
    </SettingsPage>
  );
}
```

The page shows in the Settings window's **Mods** side under your mod's name. A mod with several pages
has them as tabs there (keep the labels short; `after` orders them), and Settings search finds every
`SettingCell` by its title and hint.

`SettingsPage` is a 2-column × 6-row grid. Available controls: `ToggleSetting`, `Choice`, `Slider`,
`StepSlider`, `Buttons`, `Cycler`, `Badge`, and `Value`.

---

## Background actors, messaging & OSC

PetPlay is built on [stageforge](../../submodules/stageforge/) actors exchanging messages:

- **Create your own actor:** `await PostMan.create(new URL("./worker.ts", import.meta.url))` from
  `mod.ts`. Actors created from a mod are owned by that mod and shut down automatically when it
  stops.
- **Talk to PetPlay actors:** find actors by name with `PostMan.find("webxr")` (see
  `docs/ARCHITECTURE.md` for actor names and messages), or from UI components via the local control
  plane (`getAgentReplBaseUrl()` from `@petplay/classes/utils.ts`).
- **Type text:** `typeText("hello")` (`@petplay/classes/typeText.ts`) types where the VR keyboard
  does, in any language and on any layout. `typeText("hello you", "hello yo")` changes what you typed
  just before. `pressEnter()` presses Enter after it. `setKeyboardButton(id, { label, active, fill })`
  (`@petplay/classes/mods/keyboardButton.ts`) changes your keyboard button; `fill` is a bar from 0 to
  1. `mods/utilities/voice-typing/` uses both.
- **Talk to VRChat over OSC/OSCQuery:** mods can instantiate their own `OscQueryLink`
  (`@petplay/classes/oscQuery/oscQueryLink.ts`) directly — VRChat supports multiple OSCQuery
  clients simultaneously.

---

## Looking at the game or a desktop window

Use `watchWindow` (`@petplay/classes/watchWindow.ts`). It works the same on Windows and Linux (KDE
Plasma), finds the running game and follows it through restarts, and can share a window with other
mods and with PetPlay's own displays. **Do not call OS capture functions (X11, KWin, Win32) from a
mod**: if something is missing here, add it to this API so that it works on both platforms.

```ts
import { watchWindow } from "@petplay/classes/watchWindow.ts";

const watch = watchWindow({
  window: "game", // or an id from listWindows()
  fps: 1,
  maxWidth: 48, // shrinks the picture; leave out for full size
  onFrame: ({ pixels, width, height }) => {/* BGRA bytes */},
  onStatus: (status) => {/* "live", "no-game", "no-window", ... */},
});
await watch.stop(); // when your actor shuts down
```

Frames are copies in ordinary memory: ask for the lowest `fps` and `maxWidth` that do. They are for
measuring and snapshots, not for showing smooth video in VR. `mods/utilities/ambient-brightness/actor.ts` is
a complete example.

---

## Messages: Toaster, the HUD, the world, and the `notice` log level

The built-in **Toaster** mod (`mods/system/toaster/`, on by default) shows messages in the headset, for
PetPlay and for any mod: notices at the edge of the view, and chat lines, nameplates and labels in
the world.

```ts
import { showHudMessage, showSpatialMessage } from "@petplay/classes/toaster.ts";

// Occasional debug information: in the log, and on the HUD.
mod.notice("Loaded {count} toggles", { count });
// News with a name in it, which the log would hide, or with progress: straight to the HUD.
await showHudMessage({ icon: "🤝", text: `${name} connected` });
// Text at a place in the scene.
await showSpatialMessage({ id: "door", text: "The door", position: [0, 1.7, 0] });
```

Keep HUD messages to a few words, and rare: they interrupt someone in VR. Updating a message,
progress, icons, sounds of your own, chat stacks and everything else is in
[Toaster's README](../../mods/system/toaster/README.md).

Notifications, such as messages from friends or other tools, are not for Toaster: they wait on the
wrist (`pushToast` in `classes/environment/toastStore.ts`). To draw emoji in your own UI, see
`classes/emoji.ts`.

To talk to your own code in `webxr` from another actor, send `MODMESSAGE` with
`{ channel, data }` to `webxr` and listen with `onModMessage` (`classes/mods/modMessages.ts`).

---

## Hooking PetPlay functions (`patch`)

Modules loaded with `mod.loadInto` can hook PetPlay functions in that worker using `patch`
(`classes/mods/patch.ts`):

```ts
import { patch } from "@petplay/classes/mods/patch.ts";

export default () =>
  patch(import.meta.resolve("@petplay/classes/environment/toastStore.ts"), "pushToast", {
    before: (call) => {
      call.args[0] = { ...call.args[0], title: `[mod] ${call.args[0].title}` };
    },
  });
```

`before` mutates arguments, `after` mutates the return value, and `replace` overrides the call.
Class methods use `"Class.method"`. Returning the function `patch` returns removes the hook when
the mod unloads.

---

## Ways to load a mod

| Method | Best for | Persists? | Command / location |
|---|---|---|---|
| **CLI `--add-mod`** | Standalone mods in their own git repo (no copying, no service) | Yes (`extraModPaths`) | `./petplay --add-mod /path/to/mod.json` (or folder); `--remove-mod <id>`, `--list-mods` |
| **User mods folder** | Dropped-in or symlinked mods | Yes (needs **User Mods** on) | Linux: `~/.config/petplay/mods/` · Windows: `%APPDATA%\PetPlay\mods\` (folders & symlinks) |
| **mDNS discovery** | Companion apps (Python, Rust, C#, Deno) | While the app runs | Advertise `_petplay-mod._tcp.local` on `127.0.0.1:<port>` with TXT `path=/abs/path/to/mod.json` |
| **Control plane** | Scripts, tests, live dev (`--agent-repl`) | Until unloaded | `POST http://127.0.0.1:3987/message` with `target: "modManager"`, `type: "LOADMOD"` / `"UNLOADMOD"` |

### Companion-app mDNS discovery (`_petplay-mod._tcp.local`)

External apps can surface a VR UI inside PetPlay with zero installation steps:

1. Listen on a loopback TCP port (`127.0.0.1:<port>`).
2. Advertise `_petplay-mod._tcp.local` on `127.0.0.1` with that port and TXT record
   `path=/abs/path/to/my-mod/mod.json` (or the mod folder).
3. PetPlay connects a TCP socket to `127.0.0.1:<port>`, loads the mod with `?port=<port>` on its
   entry URL (readable via `new URL(import.meta.url).searchParams.get("port")`), and automatically
   unloads the mod as soon as the TCP connection closes or an mDNS goodbye arrives.
4. Non-loopback advertisements are ignored.

### Replacing a built-in mod

Built-in mods (such as VRChat support in `mods/system/vrc/`) can be overridden by placing or registering
a user mod with the same folder name (`id`).

---

## Editor types & IDE setup

If your mod lives in its own repository next to a PetPlay checkout (for example `../petplay`),
add a minimal `tsconfig.json` extending `tsconfig.mod.json` so your editor (VS Code, Zed, Neovim,
Cursor, etc.) resolves `@petplay/*`, `react`, `three/webgpu`, and runtime globals automatically:

```json
{
  "extends": "../petplay/tsconfig.mod.json",
  "include": ["./**/*.ts", "./**/*.tsx"]
}
```

Use Node, Bun, Deno, or standard `package.json` tooling for your own scripts and tests — PetPlay
only requires valid TypeScript/TSX when it loads the mod at runtime.

(Shipping standalone `.d.ts` type bundles with compiled PetPlay releases, for authors without a
source checkout, is tracked in `markdown/petplay-modloader/README.md`.)

---

## Imports, gotchas & release builds

- **`@petplay/` imports:** import any PetPlay module with `@petplay/<repo-path>` (e.g.
  `@petplay/classes/settings.ts`). This resolves to PetPlay's own shared module instances in both
  source checkouts and compiled release binaries.
- **Bare packages:** `react`, `three`, and packages in PetPlay's import map can be imported bare.
  Release builds can only import packages already bundled in PetPlay.
- **No `overflow: "hidden"` on uikit `Container`s:** in PetPlay's native uikit renderer,
  `overflow: "hidden"` hides child panel fills rather than clipping them. Truncate text explicitly
  (see `truncateTextSync` in `@petplay/classes/environment/ui/wrapText.ts`).
- **ASCII-only default MSDF font:** wrap user-facing strings in `drawableText(...)` from
  `@petplay/classes/environment/ui/text.tsx` and stick to ASCII labels.
- **Live iteration:** toggling a mod off and on in **Settings → Mods** (or running `LOADMOD`)
  restarts its actors and busts Deno's ESM cache for modules loaded via `addSettingsPage` and
  `mod.loadInto`, so edits take effect without restarting PetPlay. If `webxr` hot-reloads,
  `modManager` automatically restarts running mods so their pages, overlays, and wrist buttons
  re-register.

---

## Lifecycle & troubleshooting

Stopping or disabling a mod stops its host actor, which automatically:
- shuts down every actor the mod created with `PostMan.create`;
- removes its Settings pages;
- runs every cleanup function returned by `mod.loadInto(...)` (including `sceneOverlays.set`
  unsubscribes and `patch` removals);
- runs the cleanup function returned by `start(mod)`.

If a mod fails to start, PetPlay undoes its partial setup and displays the reason under
**Settings → Mods**. Full stack traces are written to PetPlay's logs
(`~/.local/state/petplay/logs/` on Linux, `%LOCALAPPDATA%\PetPlay\logs\` on Windows).

---

## Further reading

- **PetPlay internals (best explored in a local PetPlay checkout):**
  - Reference mods: `mods/utilities/example/` (minimal mod) and `mods/system/vrc/` (built-in VRChat mod)
  - Mod handle types: `classes/mods/mod.ts`
  - Extension registries (`settingsCategories`, `sceneOverlays`, `wristPages`): `classes/mods/contributions.ts`
  - Actor registry & architecture: `docs/ARCHITECTURE.md`
  - Modloader design & roadmap: `markdown/petplay-modloader/README.md`
  - Release-build verification: `utils/compiled-smoke.ts`
- **3D & VR UI frameworks used by PetPlay:**
  - [React Three Fiber (`@react-three/fiber`) docs](https://r3f.docs.pmnd.rs/)
  - [React Three XR (`@react-three/xr`) docs](https://pmndrs.github.io/xr/docs/getting-started/introduction)
  - [uikit (`@pmndrs/uikit`) docs](https://pmndrs.github.io/uikit/docs/getting-started/introduction)
