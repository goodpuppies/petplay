# PetPlay modloader

Status: prototype, 2026-12-11: the catalog and mods folders (including symlinks and
`--add-mod` / `extraModPaths`), mods as actors with a handle (`mod.shell`, `mod.loadInto`, plain
`PostMan.create`), `sceneOverlays` for custom standalone 3D/uikit overlays in `webxr`, `patch`,
Settings → Mods with each mod's failure, `LOADMOD`/`UNLOADMOD` on the mod manager, loopback mDNS
discovery (`_petplay-mod._tcp.local` with TCP liveness in `classes/mods/modDiscovery.ts`), the
VRChat mod (`mods/system/vrc/`: its pages, OSC link, world origin and presence;
[vrchat-as-a-mod.md](./vrchat-as-a-mod.md#progress)), and a user mod tested in the release build
(`utils/compiled-smoke.ts`). Mod versions and peer shipping are still design.

PetPlay loads other people's TypeScript into its own runtime. A mod is a TS/TSX module that
imports what PetPlay itself imports: three, r3f, uikit, stageforge, and PetPlay's own modules.
There is no separate mod API.

## Who it is for

1. **People with their own VR tools.** These are power users who would be modding VRChat if it
   didn't have EAC, and who already ship companion apps in Python, C# or Rust. They want an
   in-VR UI and PetPlay's capabilities (who is in the instance, peers, poses, toasts) without
   rewriting their app. See [Companion apps](#companion-apps).
2. **People who want to try something right now.** "I want to experience a thing, we have AI,
   it should take seconds." An agent writes a file and PetPlay loads it.

Loading a web page from a URL (any WebXR game) needs a browser engine. It is much later and not
part of this plan.

## Principles

- **No mod API.** Stageforge actors and three/r3f/uikit support are already the modding
  surface. A mod imports PetPlay's real modules. Anything predesigned, such as declarative JSON
  panels or a capability API, limits what mods can do later.
- **We don't design the boundary to other languages.** A mod talks to its own app however that
  app already communicates: a local WebSocket, HTTP, OSC, a pipe. PetPlay never sees that side.
  This is the VRCFaceTracking model: VRCFT loads module DLLs, and each module bridges to its own
  vendor app or SDK.
- **High trust, no confirmation prompts.** PetPlay multiplayer is a high-trust setting, and
  convenience has priority (peer networking and auto-updates are already on by default). A mod
  runs with PetPlay's full permissions.

## What a mod is

Status: prototype, 2026-12-11 (`classes/mods/`, `petplay/modHost.ts`, `petplay/modManager.ts`,
playtest `mods`, `utils/compiled-smoke.ts`).

A folder with a `mod.json` that carries **metadata and one entry**, nothing to manage. The folder
name is the mod's id.

```json
{ "name": "VRChat", "description": "OSC link, shared world position and …", "main": "mod.ts" }
```

What a mod changes is **code**: `main` runs in the mod's own actor (`petplay/modHost.ts`), and its
default export gets the mod's handle (`classes/mods/mod.ts`):

```ts
export default async function start(mod: Mod) {
  await mod.shell.addSettingsPage({ id: "camera", label: "Camera", …, page: new URL("./cameraPage.tsx", import.meta.url) });
  await mod.loadInto("webxr", new URL("./inScene.ts", import.meta.url));
  await PostMan.create(new URL("./worker.ts", import.meta.url));
}
```

Three layers:

1. **`mod.shell`**: extends PetPlay's existing chrome (so far `addSettingsPage`). The one
   deliberate API, owned by the shell. UI is passed as module URLs and the shell imports them in
   whichever worker draws it: the settings window is in `webxr`'s scene or, in VR, in the settings
   UI actor, which `webxr` forwards to and replays for (`classes/mods/webxrModShell.ts`).
2. **Actors and messages**, PetPlay's native API: `PostMan.create(url)` from the mod's code makes
   an actor the mod owns (the host sets stageforge's `ownsCreated`); actors are messaged by name
   (`main`'s `GETACTORREGISTRY`).
3. **Arbitrary modification**: `mod.loadInto(actor, url)` runs a module inside another actor's
   worker (its default export may return a cleanup), for actors that accept it
   (`classes/mods/modTargets.ts`: `webxr` and the settings UI actor so far). Code loaded that way
   can hook PetPlay's functions with `patch(moduleUrl, "name" | "Class.method", { before, replace,
   after })` (`classes/mods/patch.ts`): Harmony-style, through V8's `Debugger.setScriptSource` as
   stageforge's `HotPatch` does. It returns the removal, which the loaded module's cleanup calls.

**Stopping the mod's actor undoes the mod**, with no record of what it did. Turning it off
(Settings → Mods, `disabledMods`) makes `modManager` stop the host actor. Stageforge then stops the
actors it created (they are owned), and tells every local actor it left (`REMOVECONTACT`). Actors
that took the mod's code or pages keep the host in their addressbook, so they run that mod's
cleanups and drop its pages (`classes/mods/modTargets.ts`). The function `start` returned runs in
the host's `__SHUTDOWN__`. That is what lets a copy of a mod replace the original without PetPlay
knowing what either contains, and a mod whose host dies is cleaned up the same way.

`modManager` (created by `main` at boot) starts a `modHost` per enabled mod, follows
`disabledMods` (forwarded by `webxr`, which owns the settings file), and takes `LOADMOD {dir}` /
`UNLOADMOD {id}` for a mod in any folder: the control-plane path, used by the playtest's fixture
mod (`tests/playtest/fixtures/mods/probe/`). `MODSTATUS` on `webxr` or the settings UI actor shows
what mods hold there.

A mod that fails to start, or whose host leaves without being stopped, stays off with a reason:
`modManager` sends `MODSTATES` to the shell, which forwards it to the settings UI actor
(`classes/mods/modStates.ts`), and the Mods page shows "Not running: …" under it. Turning it
off and on tries again.

### Learned building the prototype

- **Every reply-awaited handler must return a value.** Stageforge sends no reply for `undefined`
  (`shared.ts`: `if (callbackId && ret !== undefined)`), so `PostMessage(…, true)` to a handler
  that returns nothing waits forever. The mod handlers return `true`.
- **`PostMan.create` needs the module as a string.** It posts its arguments to the System actor,
  and a `URL` object arrives as `[object Object]`.
- **A mod actor that failed to load killed PetPlay.** A worker error before the actor's
  `PostMan` exists (a missing module, a throw at the top level) reaches the host, whose crash
  hook exited. Now stageforge passes the worker's module to `onActorWorkerError` and fails the
  creation at once instead of after its timeout; the host ignores errors from a mod's worker
  (`classes/mods/workerErrors.ts`: `modHost.ts`, or a module under a folder with a `mod.json`), so
  that mod fails to start and is undone. After its `PostMan` exists, stageforge already logs an
  actor's uncaught errors and keeps it running. Playtest `mods` covers both.
- **V8 refuses most obvious ways to hook a module function.** LiveEdit
  (`BlockedByTopLevelEsModuleChange`) rejects editing a method body of a class in a module, a new
  closure in a function whose module has a `let` other functions write (most stores: the
  toast store's forwarder), and even a new reference to a module binding such as the function's
  own name. What it accepts: a function's body instrumented in place, referring only to
  `globalThis`, `this`, `arguments` and its own locals. So `patch` adds a prologue that asks the
  hook table whether to run and takes changed arguments back into the parameters, and turns
  each `return x` into `return exit(x)`. Methods are wrapped on the exported class's prototype
  instead, and `replace` reaches a function's original through its export.
- **V8 matches old to new source with a textual diff,** and an inserted `}` near the end of a
  function can be lined up with the wrong brace, reported as a top-level change; whether it
  happened depended on the length of the inserted text. The instrumentation adds no braces, and
  `patch` retries with different padding if V8 still refuses.
- **Untested: the VR settings path.** Without VR there is no settings UI actor, so forwarding and
  replay to it have only run in VR, not in a playtest.

### Open

- Cleanup when a host worker restarts (hot reload, a crash): its loaded modules are gone, so the
  mod should probably be asked to load again rather than PetPlay replaying calls.
- Which actors accept `loadInto`: all, or only ones that opt in (today: opt-in).
- Patch conflicts and ordering, and PetPlay's own hot patches meeting a mod's hooks: a hot patch
  or peer patch of a hooked module replaces the instrumentation, and its hooks stop running until
  the mod patches again.
- A mod whose host left is shown as not running, with the reason; a mod whose *other* actor
  died is not noticed. Whether to restart a mod on its own.
- How much shell API to define: settings pages now, more only when a mod needs it.
- Mod actors under `main`'s supervision, and actors that exist only while OpenVR is attached.

### Where mods live

- **Built in:** the folders of `mods/` named in `classes/mods/builtinMods.ts` (today `vrc`),
  embedded in release builds (`utils/build.ts`). Always loaded unless turned off. Other folders
  in `mods/`, such as `example/`, are source to copy and are neither shipped nor loaded.
- **User:** `mods/` in the config folder (`~/.config/petplay/mods/`, `%APPDATA%\PetPlay\mods\`),
  read only with the `userMods` setting on (Settings → Mods → User Mods, off by default).

A user mod with a built-in mod's id **replaces** it. To change a built-in mod, copy its folder
into the user mods folder and edit the copy.

**Settings → Mods** has the User Mods switch, then lists every mod with an on/off switch, stored
as the `disabledMods` setting, and RESCAN for the user folder. The `mods` feature flag
(`--dev-mods`) is gone (2026-12-11): mods ship, and user mods wait for that switch.

## Three ways in, one loader

Every path calls one function, `loadMod(fileUrl, owner)`. The owner decides when the mod is
unloaded.

| Way in | For | Lifetime |
|---|---|---|
| **Mods folder** (in `configDir()`) | standalone mods; "make me a thing" | persists; toggled per mod |
| **Discovery** (`_petplay-mod._tcp`) | companion apps | as long as the app is running |
| **Control plane** (`POST /mods {path}`, `petplay mod load ./x.tsx`) | scripts, AI agents, apps without mDNS | until unloaded, or until the caller disconnects |

Built-in mods always load, since PetPlay's own features live in them. The user folder waits for
the User Mods switch; discovery and the control plane, when they come, need one of their own.

### Discovery: the OSCQuery model, without OSC

An app announces its mod over mDNS the way OSCQuery apps announce themselves to VRChat, but with
its own service type:

```
_petplay-mod._tcp.local   instance "HapticsBridge"   127.0.0.1:<port>
TXT  path=C:\Users\…\HapticsBridge\petplay\haptics.petplay.tsx
```

On the app's side, this is a few lines; apps that use OSCQuery already have the zeroconf library:

```python
info = ServiceInfo(
    "_petplay-mod._tcp.local.",
    "HapticsBridge._petplay-mod._tcp.local.",
    addresses=[socket.inet_aton("127.0.0.1")],
    port=MOD_PORT,  # whatever the mod will talk to
    properties={"path": str(MOD_ENTRY)},
)
Zeroconf().register_service(info)
```

PetPlay's side:

- **Browse** `_petplay-mod._tcp` with the existing mDNS code (`classes/oscQuery/mdns.ts` takes
  the service type as a parameter). Accept only services at 127.0.0.1.
- **Load** the `path` as `file:///…/haptics.petplay.tsx?port=<port>`. The mod finds its app with
  `new URL(import.meta.url).searchParams`, so no API is needed. Two running instances of one app
  get two separate module instances.
- **Liveness through the advertised port.** PetPlay keeps a TCP connection open to it and
  unloads the mod as soon as that connection drops. mDNS alone is too slow: a clean exit sends a
  goodbye, but a crashed app's record can stay cached for over an hour (python-zeroconf
  gives PTR and TXT records a 75-minute TTL). The app needs nothing extra, because it is
  already listening on that port for its mod.
- **Hot reload:** `path` is a file, so PetPlay watches it. A developer saves in their own repo
  and the headset updates.

Loopback-only adds no new risk. A process that can advertise on loopback can already do
anything as the user. Services advertised by other machines on the LAN are ignored.

## Imports and compiled builds

Release builds are `deno compile` binaries. Two tests on 2026-12-10, with deno 2.9.8, a compiled
host and an import map with a bare `lib` entry:

| Test | Result |
|---|---|
| Host imports `mods/mod.tsx` from outside the binary by `file:` URL | **Works.** TS is transpiled at runtime, and the mod's bare `import … from "lib"` resolves to **the same module instance** the host uses (identity check `true`). |
| Same, but served over loopback HTTP (`http://127.0.0.1:…/remote.ts`) | **Fails:** `Module not found`. Compiled binaries import only `file:` URLs. |

So mods are always local files: discovery carries a path, and the control plane takes a path.

`utils/compiled-smoke.ts` checks this on every compiled build it runs on: it copies
`mods/utilities/example/` (not a built-in mod, so not embedded) into the app's user mods folder, starts it
with `userMods` on in its settings file, and checks that the mod's code ran in `webxr` from that folder, that its
`@petplay/` imports are PetPlay's own module instances, that its `patch` on `pushToast` applies,
that its TSX settings page (bare `react` import) registered, and that its own actor answers.
First passed 2026-12-11 on a local Linux x86_64 build; CI runs the script for the ARM64 build.
Because instances are shared, a mod's `react`, `three` and uikit are PetPlay's own copies, so
its components mount into PetPlay's scene.

- One import-map entry, `"@petplay/": "./"` (mirrored in `tsconfig.json` "paths"), lets a mod
  write `import { getSetting } from "@petplay/classes/settings.ts"` and have it work in both a
  checkout and a release build. It is `@petplay/` and not `petplay/` because Deno applies the
  import map to the entry path on the command line too: `petplay/` turned
  `deno run petplay/petplay.ts` into `./petplay.ts`.
- A mod can import only what is embedded in the binary (`utils/build.ts` `--include`s). A
  release build cannot add an npm package PetPlay doesn't use.
- **Bare npm imports need import-map entries.** Deno resolves `package.json` dependencies only
  for files inside the project, so a mod in the user mods folder failed with `Import "react" not
  a dependency and not in import map`. `deno.json` maps `react` and `react/` to the same
  `npm:react@<version>` as `package.json` (as it already does for `three`); the version must stay
  in step, or a mod's hooks would run against a second React. Each further package mods should
  import bare needs the same.
- `deno.json`'s JSX settings do reach files outside the project: the user copy's JSX compiled
  against `react/jsx-runtime`. No pragma needed.

## Stability without an API

Importing PetPlay's internals makes mods powerful, but a refactor can break them. For someone
who ships an app to strangers, that means a PetPlay update breaks their app and their users
blame them. Instead of an API, the answer is mechanics:

- **The mod can read PetPlay's version** (`buildInfo`) and say in its own app's UI that it
  doesn't support this version.
- **Load and runtime errors name the mod.** Each mod gets an error card in VR. Mods loaded
  through discovery or the control plane also get the error sent back to their owner.
- **PetPlay CI type-checks known public mods** against every change, the way crater checks Rust
  crates, so a break is seen before release.
- **The actor names in `docs/ARCHITECTURE.md` §2 are treated as stable in practice,** even
  though nothing is promised.
- **Types for authors.** A developer running a release build needs PetPlay's types to
  type-check against: a source or `.d.ts` copy shipped with releases, or extracted on demand.
  Plus an `AGENTS.md` for mod authors pointing at the real docs, since these authors work with
  AI agents.

## Failure handling

Mods written quickly by AI will often be broken, and PetPlay must stay usable:

- An **error boundary per mod**, showing an error card instead of a missing mod. Later a "Fix
  it" button hands the error to the user's agent.
- A **watchdog.** Scene mods run in the `webxr` worker, so a `while (true)` freezes the whole
  VR UI. Detect a stuck frame loop and restart with that mod disabled.
- **Safe mode:** if the last run crashed with mods loaded, start without them and say which mods
  were running.
- A **frame-time budget per mod** (the webxr frame and job logs can measure it). An expensive
  mod is paused with a toast naming it.
- **"Stop all mods"** on the wrist.

Running each mod's scene code in its own worker, contributing an IR subtree, would remove the
freeze risk completely. It costs the shared-instance simplicity. Start in-worker and see how
often freezes actually happen.

## Mods and peers

Pure-TS folder mods can be sent to trusted peers in the instance over the transport peer patches
already use. Nobody has to install a mod before seeing it. This is gated by the trust setting:
**Peer Code Patches** (`acceptPeerPatches`) is renamed to cover mods, as "Run code from trusted
peers". The proposal is for it to be on by default, so that pressing Trust is the one
deliberate step. How a mod keeps its state in sync is up to the mod: stageforge actors can
already reach each other across peers.

Mods announced through discovery are not shipped to peers, because they need their app anyway.

## Companion apps

The typical companion app is a VRChat tool: it reads avatar parameters over OSC and drives
hardware (haptics, trackers, lights), or lets friends control something on your side. It is
usually written in Python or C#, ships as a single self-updating file, and is often developed
with AI agents. Its author may maintain several such tools.

These apps tend to rebuild infrastructure PetPlay already has:

| Apps commonly build their own | PetPlay has |
|---|---|
| peer links to friends, key-pair identity, friend requests (often over iroh) | stageforge over iroh, `peers` TOFU trust |
| who is in the instance, parsed from VRChat's log | `peers` (same log, plus verified identity) |
| OSCQuery discovery | OSCQuery (`classes/oscQuery/`) |
| a browser remote | browser receiver and scene stream |
| VR presence: a desktop window the user places in a third-party overlay | native uikit panels, window capture |

What it takes for such an app to support PetPlay:

1. Ship a `*.petplay.tsx` with the app: a uikit panel that talks to the app over a loopback
   WebSocket (or whatever the app already speaks, such as the protocol of its browser remote).
2. Register `_petplay-mod._tcp` with the path and that port.
3. Nothing else. Without PetPlay, nothing reads the advertisement and the app behaves as
   before.

Later, the mod could use PetPlay's actors (`peers` for who is here, poses, toasts) where
that is better than the app's own code. The app keeps its own fallbacks for users without
PetPlay.

Some of these apps already install a SteamVR driver themselves. Copying a file into PetPlay's
mods folder would be the same idiom, but discovery makes it unnecessary.

## Case study: VRChat support as a mod

PetPlay's own VRChat support (sessions, world coordinates, OSC, camera, depth and lighting,
about 20k lines) should become a built-in mod, so that Resonite and other platforms can be
supported the same way. See [vrchat-as-a-mod.md](./vrchat-as-a-mod.md): what is coupled where,
the game-neutral concepts the core keeps, and the order of extraction.
[execution-contexts.md](./execution-contexts.md) covers where mod code runs: mods start their
own actors anywhere (tested in compiled builds), and renderers take neutral inputs rather than
mod code.
[vrchat-actors-design.md](./vrchat-actors-design.md) proposes the next step: moving VRChat's world
origin and multiplayer presence into the mod, on general features (contacts told when an actor
leaves, opt-in ownership, a SteamVR connect/disconnect list) instead of more mod bookkeeping.

## Phases

1. **Loader and mods folder** behind `--dev-mods`: mount the default export, create actors, hot
   reload, error card. Then try a vanilla `@react-three/xr` file written by an agent and record
   what breaks (`XROrigin`, `useXR`, controller components, pointer events, materials outside
   the raythree IR).
2. Done: **the `@petplay/` import alias** and a release-build test of a mod importing PetPlay
   modules (`utils/compiled-smoke.ts`).
3. Done: **Discovery** (`_petplay-mod._tcp.local`, loopback TCP liveness, `?port=`,
   `classes/mods/modDiscovery.ts` + `petplay/modManager.ts`) and **CLI registration** (`--add-mod`,
   `--remove-mod`, `--list-mods` via `extraModPaths`).
4. **Mod actor lifecycle:** actors owned by their mod, supervised by `main`, started and lost
   with OpenVR attach, listed in the registry ([execution-contexts.md](./execution-contexts.md)).
5. **Control-plane loading** (`POST /mods`, `petplay mod load`).
6. **Stability mechanics:** version available to mods, errors returned to owners, types for
   authors, CI over known mods.
7. **Peer shipping** of folder mods, and the trust setting rename.
8. Later: watchdog, safe mode, frame budget, a "Make" button on the wrist that runs the user's
   own agent in the mods folder, a list of known mods to install from.

## Open questions

- How a module declares that it is an actor rather than a component. Stageforge's existing
  conventions should decide this; avoid inventing a marker.
- How release builds give mod authors PetPlay's types.
- Whether PetPlay's mDNS code browses reliably on Windows loopback, where OSCQuery apps use
  Bonjour or their own responders.
- Whether a mod needs an explicit cleanup hook on unload beyond React unmount and actor stop.
