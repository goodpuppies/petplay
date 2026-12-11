# PetPlay as a universal decentralized multiplexer

Status: descriptor, 2026-11-25. Describes the system as one thing, across the overlay, the
scene stream, RDP and the native helpers. For identity and scope see
[what PetPlay is](./what-petplay-is.md); for how the running process is built today see
[`docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md). Each piece below is marked **built**,
**partial** or **planned**. That status is as of the date above.

## The one-sentence version

PetPlay is a userspace OS whose processes are addressable actors. The actors live on any
machine or in any browser tab, find each other through topics, and negotiate their own data
paths. Built on that, PetPlay **multiplexes** compute, displays, input, media, VR runtimes,
games, people and agents: any number of sources is composed into any number of views. No
central server is involved, and no single client owns the result.

"Multiplexer" here means three overlapping things:

- **Compute multiplexer.** One actor graph spans processes, machines and browsers. Where an actor
  runs is a placement detail; the way it is addressed and messaged doesn't change.
- **OS multiplexer.** Desktops, windows, keyboards and mice from several machines (Linux, Windows)
  are sources and sinks. They can be shown, controlled and composed in VR, in a desktop window or in a browser.
- **Game multiplexer.** A game (VRChat today) is one more source and sink. It is a feed you can
  composite, a coordinate space you can attach to, a depth buffer you can occlude against, and a
  runtime you can drive with synthetic devices. PetPlay's own 3D scene sits beside it.

## Layer map

```mermaid
flowchart TB
  subgraph CLIENTS["Clients / frontends (any number, come and go)"]
    OVR["SteamVR overlay"]
    DV["desktop view window"]
    TAB["browser tab"]
    AG["agent (HTTP REPL or actor)"]
    RA["remote agent (petplay-agent)"]
  end
  subgraph APPS["Apps: compositions of actors"]
    WX["webxr scene: displays, keyboard, wrist menu"]
    COMP["compositor: wallpaper, windows, taskbar"]
    RDPA["rdp app"]
  end
  subgraph MUX["Multiplexer services"]
    MM["mediaMux"]
    IR["inputRouter"]
    SS["scene stream store"]
  end
  subgraph SRC["Sources and sinks"]
    DS["desktopSource"]
    DI["desktopInput"]
    VS["vrchatSource"]
    OVRD["petplay_ovrdriver (synthetic devices)"]
    VRCO["VRChat origin / camera / depth"]
  end
  subgraph DATA["Data plane: negotiated transports"]
    T1["messageport / sab-ring"]
    T2["unix-seqpacket + DMA-BUF"]
    T3["websocket / webtransport"]
    T4["webrtc-video / MoQ over iroh"]
  end
  subgraph KERNEL["Kernel: Stageforge"]
    PS["PostalService + System proto-actor"]
    LC["lifecycle: create, shutdown, reload, snapshot"]
    NAT["native actors: protocol 1 NDJSON"]
  end
  subgraph NET["Discovery and reach"]
    TOP["topics (topic.petplay.fi, DHT-replaceable)"]
    IROH["iroh carrier: native + wasm"]
  end
  CLIENTS --> APPS --> MUX --> SRC
  APPS -.-> DATA
  MUX -.-> DATA
  SRC -.-> DATA
  APPS --> KERNEL
  MUX --> KERNEL
  SRC --> KERNEL
  KERNEL --> NET
```

## 1. Kernel: Stageforge actors (built)

`submodules/stageforge`. The unit of computation is the **actor**: a message handler with
`state` and a typed `api`. It runs in a worker and talks to peers only by posting messages
(`PostMan.PostMessage({target, type, payload, reply})`, a structured clone).

- **Placement kinds.** An actor can be a thread `Worker` in the host process (the default), an
  `IPCWorker` child OS process (`worker: "process"`), a **native actor** (Rust or Zig speaking
  the `protocol: 1` NDJSON control plane over stdio, `NativeStdioProxy` plus the
  `stageforge-actor` crate, or a Unix socket, `NativeUnixProxy`), or a **proxy** for an actor that
  lives in another process or on another machine (`attachProxy`, `ownership: "external"`).
  Callers see no difference: it is always an `ActorId` and messages.
- **PostalService** is the per-process runtime. It spawns and supervises workers, routes
  messages, owns the process's one remote carrier and the topic client, and nothing else
  ([design invariants](../submodules/stageforge/markdown/design-invariants.md) §1).
- **`System` proto-actor.** The main thread can be addressed locally as `System`, for things
  only it can do: DOM events, `OffscreenCanvas`, `RTCPeerConnection`, OS signals. It is never
  advertised and never reachable remotely.
- **Lifecycle as OS primitives.** `create`, `shutdown` (`__SHUTDOWN__` hook, then terminate,
  bounded), `murder`, graph `reboot`, and `RELOAD`: snapshot, then shutdown, then recreate under
  the same id, then restore. `__SNAPSHOT__`/`__RESTORE__` let an actor keep its state across a
  code change.
- **Hot patching.** Under `--watch-webxr`, every save that type-checks is patched into the
  running actors (stageforge `HotReload`). Structural changes reload the actor. The OS is meant
  to be edited while you live inside it.
- **Transparency.** Every actor is addressable, can be messaged, and can be inspected while
  running (`INSPECT`, `__HEALTH__`, `EVALJS`). That is the basis of the control plane (§9).

## 2. Discovery: topics (built)

`submodules/petplayserver`, deployed at `wss://topic.petplay.fi`.

- A **topic** is a rendezvous name. A record is `{type, topic, actorId, routes}`, where `routes`
  holds only *publishable* endpoints, which today means an iroh node id plus its relay.
- The server is a **dumb public relay**: it keeps nothing and forwards every record to every
  client. It can be swapped for a DHT without changing the record format.
- When a process hears a join, it dials the joiner and sends its own members' records
  (`TOPICRECORD`). A 15 s re-announce covers the case where both sides missed each other.
- **Topics are discovery, not security** (invariant §4). Secrets, URLs, tokens and SDP never
  appear on a topic.

## 3. Reach: one carrier per process (built)

- **`RemoteConnection`**: at most one per remote process. It carries ordinary actor messages, and
  remote actors are proxy routes on it. There are no hub-to-hub links, no hub ids and no
  hub-level negotiation (invariant §3, after the 2026-11-20 revision).
- **iroh** is the carrier. Native: `petplay-media link`, ALPN `petplay/link/1`, driven over stdio
  (`classes/irohCarrier.ts`). Browser: `submodules/petplay_mediatransport/link-web/`, an iroh wasm build that is relay-only
  (`classes/irohWebCarrier.ts`). Connections are end-to-end encrypted and authenticated by node
  id, so a node id is safe to publish.
- The result: a browser tab, a desktop PC, a headless Linux box and a Windows machine are all
  peers in one actor graph, and NAT traversal comes from iroh.

## 4. Data plane: negotiated transports (built, kinds growing)

Actor messages are the **control plane**. Anything high-rate, low-latency or zero-copy goes over a
**Transport** that two actors negotiate between themselves (invariant §6).

```ts
Transport.accept("rdp.input", (t) => { messages(t).onmessage = inject; });
const t = await Transport.open(peer, { purpose: "rdp.input" });
```

- Stageforge owns only **selection** (`TRANSPORTOFFER`, chosen by locality: same thread, same
  process, same host, network, browser) and a scoped **signaling channel** (`TRANSPORTSIGNAL`).
  Each kind is a plugin implementing `establish(ctx)`.
- `transport.connection` is the kind's own object (a MessagePort, WebSocket or WebTransport
  session); `messages(t)` is an optional framing layer on top of it.
- Channels live as long as their actors: they close on stop, murder or reload, and a reload runs
  the negotiation again.

| Kind | Reach | Carries | Status |
| --- | --- | --- | --- |
| `messageport` | threads in one process (incl. browser main ↔ worker) | structured clone, transfer | built |
| `sab-ring` | threads in one process | latest-value / ring (controller state) | precedent (`classes/controllerStateSab.ts` (deleted 2026-12-11, in git history)) |
| `unix-seqpacket` | one host | messages + fds (DMA-BUF) | precedent (`classes/gpuMediaSocket.ts`) |
| `websocket` | network, browser | binary/text messages; single-use token bound to the negotiating peer | built |
| `webtransport` | network, browser | QUIC streams; self-signed cert pinned via descriptor | built |
| `webrtc-video` | network, browser | H.264 (+ Opus) RTP via `str0m` | built (`rdp/classes/webRtcVideoTransport.ts`) |
| MoQ over iroh | network, native | media tracks | built in `petplay-media` |

## 5. Trust (deliberately thin, partial)

The kernel has **no capability or permission system**, and that is intentional
([what it is not](./what-petplay-is.md#what-it-is-not)). Trust is whatever a graph is set up
with:

- **Household** (built): a shared `.secret`. Sources and sinks join a topic derived from it and
  accept requests only as `GUARDED` messages carrying `HMAC(secret, recipient actor id)`
  (`rdp/classes/household.ts`).
- **Session links** (built): the RDP link's fragment is a session secret, and the topic is its
  hash. A tab proves the secret over iroh.
- **Planned**: proofs bound to both node ids (no replay to a third party), per-peer grants
  (seeing, watching and controlling are separate grants, asked for and revoked in VR, and input
  is never granted implicitly), and VRChat identity and friends replacing passwords between
  users.

## 6. Native helpers: the hardware boundary (built)

Native code is used where it has to be: capture, encode, GPU interop, drivers. It always runs in
a separate process, so a native crash never takes down the host.

| Helper | Role |
| --- | --- |
| `screen-streamer` (`submodules/screen-streamer`) | Desktop and window capture (portal / KDE `zkde_screencast` / Windows WGC), DMA-BUF out, uinput input injection (`--input-only`) |
| `petplay-media` (`submodules/petplay_mediatransport`) | DMA-BUF → VA-API H.264, MoQ / WebTransport / WebRTC out; VA-API or MF decode → DMA-BUF / D3D11; Opus audio; also hosts the iroh `link` endpoint |
| `petplay_ovrdriver` | SteamVR driver: synthetic headset and controllers controlled by actors; Vulkan layer for overlay/frame capture; the VRChat video source |
| overlay presenter (`native/overlayPresenter`, Zig) | native OpenVR overlay presentation path |
| OpenVR / raylib bindings (`submodules/OpenVR_TS_Bindings_Deno`, `raylib_ts_bindings_deno`) | FFI so TypeScript actors can drive OpenVR and raster directly |

## 7. Scene: one scene, many renderers (built → partial)

The 3D "desktop" is an r3f/three scene running in the `webxr` actor. It contains the spatial
graph of displays, the keyboard, attachments and the wrist menu.

- **raythree** (`submodules/raythree`) extracts the scene into a portable **IR**: assets,
  instances, materials, lights, as a structured-cloneable render list. The scene update and
  rendering are decoupled: one update per XR tick, rasterized by as many consumers as are
  registered, each at its own rate.
- **Renderers today:** the raylib overlay raster (two eye targets → varggles → OpenVR overlay),
  the `desktopView` window (its own process and rate), and the browser `SceneView` (three.js
  WebGL2, `web/scene-stream/`).
- **Scene stream** ([plan](./scene-stream/README.md), partial) turns the IR into a **reactive,
  replicated, glTF-aligned store**: tables with stable ids, change ticks per field group, and
  deltas sent latest-since-ack. There is **one writer per stream** (more writers means more
  streams, never merging, no CRDTs). Tracked poses are late-latched by the renderer, so head
  motion stays local wherever the scene is drawn. UI is `uiQuad`/`textRun` items, video is a
  `videoSurface` item that points at a media track, and assets are content-addressed.
- This is what makes the scene **multiplexable**: the same scene can be in a headset, a desktop
  window, a browser and another PetPlay at once, each drawing natively at its own frame rate.
- **Server-rendered UI**: apps write uikit/React on the server, and browsers receive only the
  scene stream and send pointer and keyboard events back. The browser has no app code.

## 8. Media and I/O: sources, sinks, and the mux (partial)

The standard **`MediaSource` contract** (`DESCRIBE`, `LISTWINDOWS`, `START`/`STOP`/`FEED`,
`FOCUSWINDOW`, `WEBRTC_OFFER`, `FEED_ENDED`) is implemented by every source, local or remote:

- `desktopSource` (`rdp/desktopSource.ts`): monitors and individual windows, on Linux and Windows.
- `desktopInput` (`rdp/desktopInput.ts`): typed pointer/button/wheel/key events → uinput or
  `SendInput`. It releases held keys on close.
- `vrchatSource` (`rdp/vrchatSource.ts`): VRChat's rendered view from `petplay_ovrdriver` →
  `petplay-media`.
- On the overlay side, `displayOverlayHost` still owns its own capture and input for live VR.
  Phase 3b of RDP moves it onto `desktopSource`/`desktopInput` as one more consumer.

The **multiplexer services** sit between apps and sources
([multiplexer-compositor](./rdp/multiplexer-compositor.md)):

- **`mediaMux`**: discovers sources (local and household), refcounts `ACQUIRE`/`RELEASE` per
  `feedId`, brokers WebRTC offers to the owning machine, and propagates `FEED_ENDED`. Planned: a
  GPU atlas per machine, so N windows become one encode and one stream, with a `crop` rect per
  window.
- **`inputRouter`**: maps per-window `(u,v)` through region and titlebar trim to the right
  machine's `desktopInput` (local over `messageport`, remote as `GUARDED` over iroh). It
  releases held keys when focus moves. Clipboard sync hooks are planned.
- **`compositor`**: the hot-reloadable window manager (wallpaper feed, floating windows, z-order,
  taskbar). It serves **1..N viewers at once** (browser and VR), and reloading it never drops an
  encoder or a capture.

Media takes the shortest path: the browser pulls video **directly from the machine that
encodes it** (Tailscale UDP, WebRTC or WebTransport), and only control goes through the
compositor's host. Audio (Opus, Windows capture built) travels on the same peer connections.

## 9. Control plane and agents (built)

- **`agentRepl`**: HTTP on `127.0.0.1:3987`. `/registry`, `/health/actors`, `/message`,
  `/eval` (JS inside any actor's worker), `/reload`, `/reboot`, `/create`.
  `petplay/client.ts` / `deno task status` are thin CLIs over it.
- **Agents are clients, not a special API.** An agent attaches to the graph the same way the
  overlay does: it messages actors, and if it needs something reusable it writes an actor and
  `/create`s it. There is no MCP, permanently. Fixed tool lists can't capture something as
  fine-grained as "embodiment in a live, programmable 3D space".
- **Embodiment path:** `petplay_ovrdriver` gives an agent a synthetic head and hands inside real
  VR apps. `vrlab` runs the whole stack hardware-free. Playtest actors query the scene for what
  is being pointed at. `agent-viz` (planned) reverses that, so the agent points.

## 10. VR and game integration (built, growing)

- **OpenVR attach/detach is a state machine**, not a lifetime: SteamVR coming or going is a
  client event, and the service re-attaches on the same process. Detach order is load-bearing:
  the runtime is released last.
- **VRChat as a coordinate space**: `VRCOrigin` and the camera origin track VRChat's play space,
  including smooth locomotion driven by a Kalman filter, so overlays can belong to the world
  rather than to the room.
- **VRChat as a depth source** ([vrchat-depth](./vrchat-depth/README.md)): an avatar shader
  encodes VRChat's depth into pixels, and PetPlay decodes them and cuts occlusion holes in its
  overlays.
- **VRChat as a feed**: `vrchatSource` makes the game a wallpaper or window in any compositor
  view, including in a browser.
- **VRChat as a body**: synthetic devices from `petplay_ovrdriver` (§9).
- OSC and the VRChat-compatible camera surface are the cooperative API side.

## 11. Service model (built)

PetPlay is an **always-on service with clients**. The SteamVR overlay, the desktop view, the
browser tab, the headless agent and a remote `petplay-agent` are each just actors that attach.
How long the service stays up is a policy: start and stop with VR, or start at login. The
structure doesn't force either. Supervision (`main`) owns boot, attach/detach and teardown order,
and `systemd` user units keep the process outside any one launcher's tree.

## Multiplexing axes at a glance

| Axis | N inputs | M outputs | Mechanism |
| --- | --- | --- | --- |
| Compute | actors on any process / machine / tab | any caller | ActorId + proxies + iroh carrier |
| Scene | one writer per stream, many streams | headset, window, browser, other PetPlay | raythree IR → scene stream store |
| Display / media | desktops, windows, VRChat, remote machines | any view, any number of viewers | `MediaSource` + `mediaMux` + `videoSurface` |
| Input | VR controllers, desktop mouse, browser DOM, agents | local or remote `desktopInput`, scene | `inputRouter`, scene hit-testing |
| Runtime | SteamVR present or not | service keeps running | attach/detach state machine |
| Games | VRChat feed, origin, depth, synthetic body | overlays, compositor, agent embodiment | §10 |
| People | friends / household peers | shared desktops and scenes | topics + guarded actor routes |
| Agents | scripts, LLM agents | same graph as humans | agentRepl, `/create`, ovrdriver |

## Worked example: a multi-machine fake desktop

A browser tab and a headset both view one workspace. VRChat, running on `homepc`, is the
wallpaper. A browser window from `cachyos` and an editor from a Windows box float on top of it.
There is a taskbar.

1. `rdp` on `homepc` starts `liaison`, `site`, `mediaMux`, `inputRouter`, `compositor`,
   `vrchatSource`, and the local `desktopSource`/`desktopInput`.
2. `petplay-agent` on `cachyos` and on Windows join the `household` topic with their
   `desktopSource`/`desktopInput`.
3. The tab loads the static page, joins `rdp-<id>` over wasm iroh, proves the session secret to
   `liaison`, and gets direct routes to `compositor` and `mediaMux`.
4. The tab opens `rdp.ui` (WebTransport) to `compositor` and receives scene-store deltas: the
   wallpaper `videoSurface`, window chrome and the taskbar, all uikit rendered on the server.
5. Clicking "cachyos → Browser" in the taskbar: `compositor` sends `ACQUIRE` to `mediaMux`, which
   sends a `GUARDED START` over iroh to cachyos's `desktopSource` and gets back a `feedId`. The tab
   opens `rdp.media` (`webrtc-video`) for that feed, and the RTP comes straight from cachyos.
6. Clicks on that window go tab → `compositor` → `inputRouter` → `GUARDED INPUT` → cachyos's
   `desktopInput` → uinput.
7. The same `compositor` serves the headset as a second viewer. Hot-reloading `compositor` to
   restyle the taskbar keeps every stream running.

Nothing in that example is special-cased. Each step is an actor message or a negotiated
transport. Swap VRChat for any other source, or the browser for any other renderer, and the
graph doesn't change shape.

## Design rules that hold it together

1. **Everything is an actor; everything is addressable.** No hidden singletons, no second API.
2. **Main thread minimal.** PostalService enables; actors decide.
3. **Control in messages, data in transports.** Never stream pixels through `PostMessage`.
4. **Topics find, routes authenticate, actors authorize.**
5. **No hub machinery.** One dumb connection per remote process; actors negotiate everything else.
6. **One writer per stream.** Composition happens by mounting more streams, not by merging.
7. **The renderer owns the camera and the tracked poses.** Producers never bake in a pose.
8. **Long-lived owners, hot-reloadable UI.** Encoders, captures and input stay in
   `mediaMux`/sources, and the UI layer can reload freely.
9. **Native at the edges, in its own process.**
10. **Leave state policy open.** The kernel offers snapshots, and what happens when a peer leaves
    is decided per situation.

## What is still missing

- Scene-stream store as the single IR across all renderers (raylib still consumes the old IR).
- `displayOverlayHost` on `desktopSource`/`desktopInput` (RDP phase 3b), and the `gateway` actor
  absorbing the ad hoc servers.
- Several writers per scene (ownership per subtree), and renderers that consume several streams
  (an app's own stream embedded as a subtree).
- Node-id-bound proofs, per-peer grants, VRChat identity.
- Moving an actor route from relay iroh onto a direct transport without loss; reconnecting a
  carrier.
- Linux audio capture, clipboard sync, the per-machine GPU atlas.
- Overlays placed in external coordinate spaces as a first-class primitive (around 3.0).
- `agent-viz`, and a general-purpose synthetic body (arbitrary poses, buttons, sticks).
- p2p shared apps between users, including the original shared text editor. This is out of 2.x
  scope ([PetPlay 2.0](./petplay-2.0/README.md#not-in-2x)), but nothing above rules it out.

## Where things live

| Piece | Path |
| --- | --- |
| Kernel | `submodules/stageforge` (`src/lib/Transport.ts`, `Remote.ts`, `transports/`) |
| Topic relay | `submodules/petplayserver` |
| iroh carrier | `submodules/petplay_mediatransport/src/link.rs` and `link-web/`; `classes/irohCarrier.ts`, `classes/irohWebCarrier.ts` |
| Host service | `petplay/petplay.ts`, `petplay/petplayServer.ts`, `petplay/main.ts` |
| Scene + overlay | `petplay/webxr.ts`, `classes/webxrhost.ts`, `classes/environment/` |
| IR | `submodules/raythree`, `classes/webxrRaythreeScene.ts`, `web/scene-stream/` |
| RDP / multiplexer | `rdp/` (`mediaMux.ts`, `inputRouter.ts`, `compositor.tsx`, `liaison.ts`, `agent.ts`) |
| Media | `submodules/petplay_mediatransport`, `submodules/screen-streamer` |
| Synthetic VR | `submodules/petplay_ovrdriver`, `deno task vrlab` |
| Control plane | `petplay/agentRepl.ts`, `petplay/client.ts` |
