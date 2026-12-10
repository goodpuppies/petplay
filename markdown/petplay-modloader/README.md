# PetPlay modloader

Status: first part implemented, 2026-12-10: the catalog and mods folders, UI surfaces with their
contribution points, Settings → Mods, and the VRChat UI as the built-in `mods/vrc/`
([vrchat-as-a-mod.md](./vrchat-as-a-mod.md#progress)). Discovery, the control plane, actors and
the rest are still design.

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

A folder with a `mod.json` (`classes/mods/catalog.ts`). The folder name is the mod's id.

```json
{
  "name": "VRChat",
  "description": "VRChat camera, OSC and world-origin pages",
  "entries": { "settings": "settings.tsx", "wrist": "wrist.tsx" }
}
```

Each entry is a module whose **default export is a React component**, mounted on one **surface**
while the mod is enabled (`classes/mods/ModSurface.tsx`):

| Surface | Mounted in | Worker |
|---|---|---|
| `settings` | the settings window | the settings UI actor |
| `wrist` | the wrist menu | `webxr` |

Surfaces are per UI root because PetPlay's UI runs in several workers: the settings window is its
own actor, and a component can only add to the UI of the worker it runs in. One entry per surface
also keeps each worker from loading code it does not need.

A component usually renders nothing and **contributes** to PetPlay's UI through registries
(`classes/mods/contributions.ts`): settings categories, wrist pages, the wrist face's status line.
These are PetPlay's own lists, made extendable; the built-in entries go through the same code.
Turning a mod off unmounts its components, which takes their contributions with them. An entry
that throws is unmounted on its own and logged (`petplay.mods`); the rest of PetPlay keeps
running.

Planned: a `scene` surface (components in the `webxr` scene, as grabbable nodes) and actor
entries created with `PostMan.create(url)` under mod ownership
([execution-contexts.md](./execution-contexts.md)). A mod can already import further modules
relative to itself, open sockets, read files, start processes and message any actor.

### Where mods live

- **Built in:** `mods/` in the repo, embedded in release builds (`utils/build.ts`
  `--include ./mods/`). Always loaded unless turned off.
- **User:** `mods/` in the config folder (`~/.config/petplay/mods/`, `%APPDATA%\PetPlay\mods\`),
  read only with the `mods` feature flag on for now.

A user mod with a built-in mod's id **replaces** it. To change a built-in mod, copy its folder
into the user mods folder and edit the copy.

**Settings → Mods** (behind the `mods` flag) lists every mod with an on/off switch, stored as
the `disabledMods` setting, and RESCAN for the user folder.

## Three ways in, one loader

Every path calls one function, `loadMod(fileUrl, owner)`. The owner decides when the mod is
unloaded.

| Way in | For | Lifetime |
|---|---|---|
| **Mods folder** (in `configDir()`) | standalone mods; "make me a thing" | persists; toggled per mod |
| **Discovery** (`_petplay-mod._tcp`) | companion apps | as long as the app is running |
| **Control plane** (`POST /mods {path}`, `petplay mod load ./x.tsx`) | scripts, AI agents, apps without mDNS | until unloaded, or until the caller disconnects |

Built-in mods always load, since PetPlay's own features live in them. Everything else (the
Mods menu, the user folder, and later discovery and the control plane) sits behind the `mods`
feature flag (`--dev-mods`, `classes/featureFlags.ts`) until it is ready for users.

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
| peer links to friends, key-pair identity, friend requests (often over iroh) | stageforge over iroh, `vrcPeers` TOFU trust |
| who is in the instance, parsed from VRChat's log | `vrcPeers` (same log, plus verified identity) |
| OSCQuery discovery | OSCQuery (`classes/oscQuery/`) |
| a browser remote | browser receiver and scene stream |
| VR presence: a desktop window the user places in a third-party overlay | native uikit panels, window capture |

What it takes for such an app to support PetPlay:

1. Ship a `*.petplay.tsx` with the app: a uikit panel that talks to the app over a loopback
   WebSocket (or whatever the app already speaks, such as the protocol of its browser remote).
2. Register `_petplay-mod._tcp` with the path and that port.
3. Nothing else. Without PetPlay, nothing reads the advertisement and the app behaves as
   before.

Later, the mod could use PetPlay's actors (`vrcPeers` for who is here, poses, toasts) where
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

## Phases

1. **Loader and mods folder** behind `--dev-mods`: mount the default export, create actors, hot
   reload, error card. Then try a vanilla `@react-three/xr` file written by an agent and record
   what breaks (`XROrigin`, `useXR`, controller components, pointer events, materials outside
   the raythree IR).
2. **The `@petplay/` import alias** and a release-build test of a mod importing PetPlay modules.
3. **Discovery** (`_petplay-mod._tcp`, port liveness, `?port=`), tried with a small Python
   companion app on Windows and Linux.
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
