# Moving VRChat's actors into the mod

Status: proposal, 2026-12-10. Follows [vrchat-as-a-mod.md](vrchat-as-a-mod.md) step 1 (the UI) and
the mod handle in [README.md](README.md#what-a-mod-is).

Step 1 moved VRChat's settings pages into `mods/vrc/`. What is left in the core is the part that
does the work: two actors that talk to VRChat, and the places in `webxr`, `desktopView` and
`main` that know them by id. This proposal moves the actors into the mod and replaces the
hard-wired ids with three small pieces of mod plumbing:

1. **Named services**: a mod provides an actor under a name, and the core looks the name up.
2. **OpenVR lifetime for mods**: a mod can run something while OpenVR is attached.
3. **A neutral world origin**: the core places shared things in "the world" without knowing
   which game defines it.

## What exists today

Two actors, both created by `petplay/main.ts`:

- **`cameraOrigin`** (`petplay/VRCOriginCamera.ts`, ~800 lines). The name undersells it: it is
  PetPlay's **VRChat OSC link**. It holds the OSCQuery connection (`VrchatOscQueryLink`), avatar
  parameters and height, the world-origin samples VRChat sends over OSC, and the stream camera's
  pose and control. It is a control-plane actor: created at boot, running with or without
  SteamVR.
- **`origin`** (`petplay/VRCOrigin.ts`, ~700 lines). It turns the link's samples and the HMD
  pose into **VRChat's world origin in OpenVR Standing space** and pushes it to `webxr`
  (`ORIGINUPDATE`), which places shared displays in it. It draws an overlay, so it lives only
  while OpenVR is attached (created by the supervisor, `INITOVROVERLAY` with the overlay pointer).

```mermaid
flowchart TB
  subgraph core["core (petplay/)"]
    main["main<br/>supervisor"]
    webxr["webxr<br/>scene"]
    desk["desktopView"]
    client["client / agent REPL<br/>actor registry"]
    hmd["hmd<br/>(attach-scoped)"]
  end
  subgraph vrcCore["VRChat code still in core"]
    link["cameraOrigin<br/>VRCOriginCamera.ts<br/>OSC link + camera"]
    origin["origin<br/>VRCOrigin.ts<br/>(attach-scoped)"]
    webxrVrc["in webxr: vrcCameraStore,<br/>SETVRCORIGIN, STICKS"]
  end
  subgraph mod["mods/vrc"]
    pages["cameraPage / oscPage"]
  end
  VRChat(("VRChat<br/>OSC / OSCQuery"))

  main -- "create, ASSIGNWEBXR,<br/>STARTCAMERAORIGIN" --> link
  main -- "create on attach, INITOVROVERLAY,<br/>ASSIGNHMD, ASSIGNVRC, ADDOVERLAY, STARTORIGIN" --> origin
  main -- "cameraOriginTarget" --> desk
  main -- "registry: cameraOrigin, origin" --> client
  link <--> VRChat
  origin -- "GETCOORDINATE, GETORIGINSAMPLES,<br/>GETAVATARHEIGHT, WATCHAVATAR" --> link
  origin -- "GETHMDPOSITION" --> hmd
  origin -- "ORIGINUPDATE" --> webxr
  webxr -- "STICKS" --> origin
  link -- "VRCCAMERADEBUGUPDATE" --> webxr
  desk -- "SETUSERCAMERAPOSE, SETUSERCAMERAFLYING,<br/>GETUSERCAMERACONTROLENDPOINT" --> link
  pages -- "control plane, by name" --> link
  webxr --- webxrVrc
```

The ids flow one way, from `main` into everyone else (`ASSIGN*`, `cameraOriginTarget`,
`ASSIGNVRC`). That is the thing to undo: once the actors belong to a mod, `main` does not create
them and cannot hand their ids out.

## Proposed shape

```mermaid
flowchart TB
  subgraph core["core"]
    main["main<br/>supervisor"]
    services[("services<br/>name → actor")]
    mm["modManager"]
    webxr["webxr<br/>places shared things<br/>in world.origin"]
    desk["desktopView"]
    client["client / registry"]
    hmd["hmd"]
  end
  subgraph mod["mods/vrc (one modHost)"]
    start["mod.ts start()"]
    link["oscLink.ts<br/>(was VRCOriginCamera)"]
    origin["worldOrigin.ts<br/>(was VRCOrigin)"]
    inScene["inScene.ts<br/>loadInto webxr:<br/>camera debug view"]
    pages["settings pages"]
  end
  VRChat(("VRChat"))

  start -- "createActor" --> link
  start -- "provide vrchat.link" --> services
  start -- "whileOpenVr: createActor" --> origin
  origin -- "provide world.origin<br/>(while attached)" --> services
  start -- "loadInto webxr" --> inScene
  start -- "shell.addSettingsPage" --> pages

  main -- "OPENVR attach / detach<br/>{overlay, hmd}" --> mm
  mm -- "to each modHost" --> start
  services -- "changed: world.origin" --> webxr
  services -- "changed: vrchat.link" --> desk
  services -- "list" --> client

  link <--> VRChat
  origin -- "samples, height" --> link
  origin -- "GETHMDPOSITION" --> hmd
  origin -- "WORLDORIGIN (neutral)" --> webxr
  webxr -- "STICKS" --> origin
  desk -- "user camera control" --> link
  pages -- "by name" --> link
```

What changes in meaning:

- The core no longer **names** VRChat anywhere on these paths. It knows `world.origin` (anything
  that can say where the shared world sits in Standing space) and, for now, `vrchat.link` in the
  desktop view (see [Desktop view camera](#desktop-view-camera)).
- Turning the VRChat mod off removes the OSC link, the world origin and the camera debug view.
  Shared displays should fall back to the room (Standing space), the state before VRChat first
  sends an origin. Today `webxr` keeps the last origin it got, so withdrawing `world.origin` has
  to reset it explicitly (new behaviour).

## The three pieces

### 1. Named services

A table in `main`: `name → actor id`, with change notifications.

- **Provide.** `mod.provide(name, actor)` on the handle; `modHost` records it like every other
  call, so stopping the mod withdraws it. Core actors can provide too (`main.provide` for its
  own), which lets the core's actor registry become one more consumer instead of a special list.
- **Use.** `services.get(name)` returns the actor or `null`; `services.watch(name, fn)` calls back
  on every change, including going away. In a worker it is a message to `main` and a topic for
  changes (stageforge topics already do fan-out).
- **Conflicts.** One provider per name; the last to provide wins, and the previous one is told
  (`SERVICELOST`). A user's copy of a mod providing the same name then replaces the built-in one
  without either knowing, matching how a copied mod replaces the original.
- **Not an API surface.** A service is only a name for an actor. What the actor accepts is its
  own message table, typed by the module that defines it, as for any actor.

Replaces: `ASSIGNVRC`, `cameraOriginTarget` (both the scene payload and `SETDESKTOPVIEWCONFIG`),
`clientActors.cameraOrigin`, and the `["origin", attachment.origin]` registry entry.

### 2. OpenVR lifetime for mods

The supervisor already creates attach-scoped actors on attach and stops them on detach. Mods get
the same, through the manager:

```mermaid
sequenceDiagram
  participant S as main (supervisor)
  participant M as modManager
  participant H as modHost (vrc)
  participant O as worldOrigin (mod actor)
  participant W as webxr
  S->>M: OPENVRATTACHED {overlay, hmd, attachCount}
  M->>H: OPENVRATTACHED (each running mod)
  H->>H: run mod.whileOpenVr callbacks
  H->>O: createActor, INITOVROVERLAY, ASSIGNHMD, STARTORIGIN
  H->>S: provide world.origin = O
  S-->>W: services changed: world.origin
  O->>W: WORLDORIGIN {standing, motion}
  Note over S,O: SteamVR goes away
  S->>M: OPENVRDETACHING (awaited)
  M->>H: OPENVRDETACHING
  H->>O: cleanup: STOPORIGIN, shutdown
  H->>S: withdraw world.origin
  M-->>S: done
  S->>S: stop hmd, then the OpenVR runtime
```

- `mod.whileOpenVr(async (vr) => cleanup)`: runs now if attached, again on every attach; the
  cleanup runs on detach and when the mod stops.
- **Detach is awaited.** Native pointers must not outlive the runtime (the supervisor tears down
  in dependency order for that reason), so the supervisor waits for mods' cleanups, with a
  timeout, before it stops the HMD actor and the runtime. A mod that does not finish in time has
  its attach-scoped actors shut down for it.
- A mod started while OpenVR is attached gets the callback at once; a mod stopped while attached
  runs the cleanup first.

### 3. A neutral world origin

`webxr` today has `SETVRCORIGIN`, `vrcOriginMotion`, `applyVrcOrigin` and forwards stick input
(`STICKS`) to the origin actor so it can filter VRChat locomotion. The shape of that data is not
VRChat-specific: a Standing-space transform plus a motion model.

- Rename to `WORLDORIGIN {standing, motion}` / `worldOrigin` in `webxr`, accepted from whoever is
  `world.origin`, and forwarded as today to the render owner (`SETVRCORIGIN` there becomes
  `SETWORLDORIGIN`). `STICKS` goes to `world.origin` if it is there.
- When `world.origin` is withdrawn, `webxr` resets to Standing space and tells the render owner.
- `classes/vrcOriginTransform.ts` splits: the math (`evaluate…Motion`, the transform type) stays
  in the core as `classes/worldOrigin.ts`; the VRChat-specific decoding (`vrcOriginCodec.ts`,
  avatar height handling) moves to the mod.
- A Resonite mod would provide `world.origin` from its own source, and nothing in `webxr`
  changes.

## Desktop view camera

`desktopView` flies VRChat's user camera from the desktop (`SETUSERCAMERAPOSE`,
`SETUSERCAMERAFLYING`) and shows a depth debug view. That is VRChat behaviour inside a core
actor. Two ways:

- **Now:** it watches `vrchat.link` and turns the feature off when the link is not there. Small
  change, keeps working.
- **Later:** the mod adds it, by `loadInto("desktopView", …)` once `desktopView` accepts mod
  code, or by `patch` on its input handling. Worth doing when a second game wants a desktop
  camera, not before.

The proposal takes "now".

## What gets edited

| File | Change |
|---|---|
| `classes/mods/services.ts` (new) | the table, `provide` / `get` / `watch`, change topic |
| `petplay/main.ts` | hosts the table (`PROVIDE`, `WITHDRAW`, `GETSERVICE`, `SERVICES`); stops creating `VRCOriginCamera` and `VRCOrigin`; removes `ASSIGNVRC`, `STARTCAMERAORIGIN`, `cameraOriginTarget` wiring; supervisor sends `OPENVRATTACHED` / awaits `OPENVRDETACHING` to `modManager`; registry built from services |
| `petplay/modManager.ts` | forwards attach/detach to every running host; replays attach to a mod started while attached |
| `petplay/modHost.ts` | `provide` (recorded, withdrawn on stop); `whileOpenVr` callbacks and their cleanups |
| `classes/mods/mod.ts` | `Mod.provide`, `Mod.whileOpenVr`, the `OpenVr` handle type |
| `petplay/webxr.ts` | `ORIGINUPDATE` → `WORLDORIGIN`, reset on withdraw; `STICKS` to `world.origin`; drops `VRCCAMERADEBUGUPDATE` (moves to the mod's in-scene module) |
| `petplay/overlayRenderOwner.ts` (`SETVRCORIGIN`) | → `SETWORLDORIGIN`, with a reset |
| `classes/vrcOriginTransform.ts` | split: core `classes/worldOrigin.ts` (math, types), the rest to the mod |
| `classes/environment/vrcCameraStore.ts`, its use in `scene.tsx` | move to the mod's `inScene.ts` (a scene contribution) |
| `petplay/desktopView.ts` | `cameraOriginTarget` → `services.watch("vrchat.link")` |
| `petplay/client.ts` | health and registry from services |
| `petplay/VRCOriginCamera.ts` → `mods/vrc/oscLink.ts` | moved; `ASSIGNWEBXR` replaced by a `world`/`webxr` service lookup |
| `petplay/VRCOrigin.ts` → `mods/vrc/worldOrigin.ts` | moved; `ASSIGNVRC` replaced by `get("vrchat.link")`; sends `WORLDORIGIN` |
| `mods/vrc/mod.ts` | creates the link, provides it, `whileOpenVr` for the origin, `loadInto` the scene part |
| `mods/vrc/oscPage.tsx` | names the service instead of the `cameraOrigin` actor name |
| `tests/playtest/mods.ts` | VRChat mod off: `vrchat.link` and `world.origin` gone, desktop view and scene keep running; on: back |
| `utils/*` probes using `cameraOrigin` / `origin` by name | use the service names |

Things this deliberately does not touch: `vrcPeers` (sessions and identity; the next candidate,
but it is wired into networking and trust), `classes/vrchatDepth/` (the deep render work, later),
the Unity projects.

## Order

```mermaid
flowchart TD
  A["1. services table + mod.provide<br/>core actors provide their own names"] --> B
  B["2. move the OSC link to mods/vrc<br/>provides vrchat.link;<br/>desktopView + oscPage use the name"] --> C
  C["3. mod OpenVR lifetime<br/>attach / awaited detach via modManager"] --> D
  D["4. neutral world origin in webxr<br/>WORLDORIGIN, classes/worldOrigin.ts"] --> E
  E["5. move VRCOrigin to mods/vrc<br/>provides world.origin while attached"] --> F
  F["6. camera debug view into the mod's<br/>in-scene module"]
```

Steps 1–2 can be verified by playtest without a headset. Steps 3–5 change the supervisor's
attach and detach path and need a live SteamVR session to verify; do them with PetPlay stopped
and test in VR after. Step 4 can land before 5 with the existing `VRCOrigin` sending the new
message.

## Open

- **Service names.** `vrchat.link`, `world.origin` here. A dotted owner prefix for game-specific
  services, a bare noun for neutral ones?
- **Mod off means no OSC.** Turning the VRChat mod off stops all OSC to VRChat and shared world
  placement, not only its pages. That is what "off" should mean, but the Mods page should say so.
- **Which `webxr` service.** Mod actors still need `webxr`'s id (the link sends camera debug
  updates there). Core actors provide their own names (`scene`, `desktop`), so mods look them up
  the same way, instead of `GETACTORREGISTRY`.
- **Detach timeout.** How long the supervisor waits for mods before shutting their attach-scoped
  actors itself.
- **Hot reload of a moved actor.** `VRCOrigin` keeps state across hot reload (`__SNAPSHOT__`);
  that keeps working for a mod-created actor, but a reload of `mod.ts` itself restarts the mod.
