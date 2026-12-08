# Splitting `webxr` into Multi-Source IR Actors

Status: **Plan (draft)** — grounded in the current `overlayRenderOwner` / `WebXRRaythreeRenderPayload` architecture (`docs/ARCHITECTURE.md`).

## Motivation

Today `petplay/webxr.ts` is a single Deno worker isolate that owns the entire R3F + `@pmndrs/uikit` scene graph, IWER session, pointer raycasting, grab/snap physics, shared-scene multiplayer, and Raythree IR extraction:

- **Cold-mount stalls block everything:** Opening Settings for the first time mounts 179 uikit `Content` nodes / 436 `Component`s (~44 ms stall); showing the window layer mounts displays + keyboard (~35 ms stall). Because everything shares one JS thread, any cold mount or Yoga/MSDF burst drops frames for the whole scene.
- **One large V8 heap:** Keeping `WindowLayer`, `Keyboard` (180 `Content`s), `Settings` (179 `Content`s), `WristMenu`, and `Toasts` mounted in one isolate grows the heap to ~150–250 MB, turning Major GCs into 30–60 ms stop-the-world pauses.
- **Unnecessary 90 Hz work on idle UI:** `overlayRenderOwner` already runs in its own OS process at 90/120 Hz, re-posing every `renderAnchor` from fresh OpenVR poses and caching native quad textures by `contentRevision`. Static UI panels do not need a 90 Hz R3F loop when nobody is pointing at them.
- **Extensibility:** Multiplexing multiple IR producers in `overlayRenderOwner` also opens the door for independent widgets/plugins to render overlays without touching `webxr`.

## Target Architecture

```mermaid
graph LR
  subgraph PRODUCERS["IR Producer Actors (coarse, 2-3 workers)"]
    WS["webxr (workspace)<br/>displays, grab/carry, lasers,<br/>shared scene, spatial graph"]
    SET["settingsUi (pilot)<br/>SettingsWindowOverlay<br/>(0 Hz when idle)"]
    CHR["chromeUi (later)<br/>wrist menu, keyboard, toasts<br/>(0 Hz when unhovered)"]
  end

  subgraph PRESENT["Decoupled Presenters"]
    ORO["overlayRenderOwner<br/>Map<sourceId, Inbox> + IR merge<br/>120 Hz renderAnchor re-pose<br/>coarse ray arbiter"]
    DV["desktopView / scene-stream<br/>multi-source IR consumer"]
  end

  WS -->|"IR (sourceId='webxr')"| ORO
  SET -->|"IR (sourceId='settings')"| ORO
  CHR -->|"IR (sourceId='chrome')"| ORO
  ORO -->|"WEBXRVIEWFRAMEACK (per sourceId)"| WS
  ORO -->|"WEBXRVIEWFRAMEACK (per sourceId)"| SET
  ORO -->|"coarse ray winner + hit distance"| WS
  ORO -->|"focused ray + buttons"| SET
  WS --> DV
  SET --> DV
```

### Design Principle: Coarse Splits, Not Micro-Actors

Each Deno `Worker` loading Three.js + React + R3F + `@pmndrs/uikit` costs ~35–50 MB RSS and ~300–500 ms cold startup. The split should stay at **2–3 coarse actors**:

| Actor | Owns | Cadence |
| --- | --- | --- |
| `webxr` (`workspace`) | Displays, grab/carry/snap physics, lasers, pointers, shared-scene multiplayer, spatial graph | Display Hz while active |
| `settingsUi` (Phase 3 pilot) | `SettingsWindowOverlay` (179 `Content`s, 436 `Component`s) | 0 Hz when closed or unhovered + no active springs; display Hz while hovered/animating |
| `chromeUi` (Phase 4, optional) | `WristMenuPanel`, `Keyboard`, `WristToastStack`, `VrcTofuPromptOverlay` | 0 Hz when unhovered + no active springs; display Hz while hovered/animating |

---

## Phase 1: Multi-Source IR Multiplexing in `overlayRenderOwner`

Zero-regression foundation: existing `webxr` continues publishing with default `sourceId = "webxr"`.

### 1.1 Wire & Delivery Contract
- Add optional `sourceId?: string` to `SceneDelivery` ([classes/overlaySceneDelivery.ts](../classes/overlaySceneDelivery.ts#L4-L11)) and `OverlayScenePacket` ([classes/overlaySceneWire.ts](../classes/overlaySceneWire.ts#L13-L16)), defaulting to `"webxr"`.
- Add `REMOVEOVERLAYSOURCE` message `{ sourceId: string }` to `petplay/overlayRenderOwner.ts` so a closing/unloading actor cleanly removes its surfaces, native quads, and adopted assets.

### 1.2 Per-Source Inbox, Decoder & Backpressure
In [petplay/overlayRenderOwner.ts](../petplay/overlayRenderOwner.ts#L224):
- Replace the single `inbox = new OverlaySceneInbox()` and `wireDecoder` with:
  ```ts
  type OverlaySourceSlot = {
    sourceId: string;
    inbox: OverlaySceneInbox;
    decoder: OverlaySceneWireDecoder;
    ackTarget: string | null;
    lastReceivedAt: number;
  };
  const sources = new Map<string, OverlaySourceSlot>();
  ```
- Route `WEBXRVIEWFRAMEACK` back to each slot's `ackTarget` independently so a stalled or sleeping source never blocks delivery credits for other sources.
- Keep fast-path zero-copy when `sources.size === 1` and the sole source is `"webxr"` (zero overhead until a second source connects).

### 1.3 Deterministic IR Merge (`classes/overlaySceneMerge.ts`)
When `sources.size > 1`, merge each source's latest `WebXRRaythreeRenderPayload` right before `nativeLayer.present(...)` and `renderer.renderRaythreeFrame(...)`:
- **Asset IDs (`geometries`, `materials`, `textures`):** prefix string IDs with `${sourceId}:` (or remap numeric IDs into per-source bands) on both `assets` and `frame.instances` references so two `RaythreeExtractor` instances never collide on `geo_1` / `mat_1`.
- **UI `rootIndex`:** accumulate `rootOffset` across sources; add `rootOffset` to each source's `panels[i].rootIndex`, `texts[i].rootIndex`, `images[i].rootIndex`, and `surfaces[i].rootIndex`.
- **UI `surfaceId`:** prefix with `${sourceId}:` (leaving `"webxr"` unprefixed if any existing overlay-key matchers depend on bare keys, or normalizing cleanly).
- **UI `depthPanelIndex`:** add `panelOffset` (number of merged panels prior to this source) to each `surface.depthPanelIndex`.
- **Text `geometry.id`:** offset or namespace per `sourceId` so `WebXROverlayRaylib`'s glyph-geometry cache never collides across workers.
- **Camera / frame / `vrcDepthAlignment`:** taken from the primary `"webxr"` source.

### 1.4 Parity with `desktopView` & `scene-stream`
- Allow `petplay/desktopView.ts` and `classes/sceneStoreWriter.ts` to accept the same `sourceId`-tagged frames (or consume the merged IR) so `--novr`, `desktopView`, and `playtest` see all actors.

---

## Phase 2: Coarse Ray Arbitration & Focus Routing

### The Coupling Problem
Today `@pmndrs/pointer-events` runs one raycast over the single R3F scene in `webxr`, which automatically resolves occlusion between surfaces (e.g. Settings at 0.8 m blocking Display-1 at 1.4 m) and tells the laser beam where to stop. Separate R3F actors cannot see each other's geometry.

### Solution: Coarse Surface-Quad Arbiter
`overlayRenderOwner` already has the fresh 120 Hz world pose of every controller ray (`left-ray`, `right-ray`) and every UI surface (`ui.surfaces` with `worldMatrix`, `pixelWidth`, `pixelHeight`) and display quad (`overlayRole: "display"`).

1. **Coarse ray intersection (< 5 µs/frame):**
   - For each hand (`left`, `right`), intersect the fresh ray against every active source's surface quads (and display quads).
   - Pick the nearest hit `(sourceId, surfaceId, distance, hitPlane)` per hand.
   - If a grab is currently active on a hand, **lock** that hand's focus to the grabbing `sourceId` until release (so fast hand movement never drops a drag onto another actor).
2. **Targeted pointer delivery:**
   - Only the winning `sourceId` receives active pointer ray + trigger/squeeze/thumbstick updates for that hand.
   - When the winning `sourceId` changes, send a single synthetic `pointerLeave` / unfocused state to the previous winner so hover states clear cleanly.
3. **Laser & cursor feedback:**
   - Return `(hitDistance, cursorPlane)` for each hand so the laser beam in `workspace` (and `NativePanelOverlayLayer`'s 120 Hz flush cursor) stops cleanly at the nearest surface regardless of which actor owns it.
4. **0 Hz idle sleep for secondary UI actors:**
   - When a secondary UI actor has no focused/hovered hand, `getActiveSpringCount() === 0`, and no pending React commit, it pauses its R3F `advance()` loop completely (0 CPU, 0 KB/f heap churn).
   - Any incoming pointer focus, state message, or timer wakes it immediately for the active frames, then lets it sleep again once springs settle.

---

## Phase 3: Pilot Actor — `SettingsWindowOverlay`

`SettingsWindowOverlay` ([classes/environment/settingsWindowOverlay.tsx](../classes/environment/settingsWindowOverlay.tsx)) is the ideal first extraction:
- **Highest stall payoff:** 179 `Content` nodes / 436 `Component`s, ~44 ms cold-mount stall.
- **Cleanest boundary:** Already renders as a standalone `settingsWindowOverlay` quad and interacts primarily with `classes/settings.ts` and a few actor RPCs.

### Shared-State Sync Needed for the Pilot
Audit of module singletons currently read by `SettingsWindow` ([classes/environment/ui/settingsWindow.tsx](../classes/environment/ui/settingsWindow.tsx)):
- `classes/settings.ts`: already backed by `settings.json` + change listeners; add lightweight broadcast over `PostMan` (or a `settings` topic) so writes in `settingsUi` immediately update `webxr` and `overlayRenderOwner` without polling disk.
- `classes/environment/settingsWindowStore.ts`: replace in-memory open/close boolean with `OPEN_SETTINGS` / `CLOSE_SETTINGS` messages to `settingsUi` (plus initial placement pose relative to HMD).
- `classes/environment/haptics.ts`: forward `HAPTIC_PULSE` to `webxr` / `DirectOpenVrInputSource` (a single tiny fire-and-forget message on hover/click).
- `OscPage` / audio / VRC depth controls: already talk to other actors via `PostMan.PostMessage`.

### Lifecycle
- Spawn `petplay/settingsUi.ts` lazily on first Settings open (or warm-start in the background 2 s after boot so first open is instant without delaying VR startup).
- On close, hide + publish empty payload (or `REMOVEOVERLAYSOURCE`) and drop to 0 Hz idle.

---

## Phase 4: Optional `chromeUi` Actor (Wrist Menu, Keyboard, Toasts)

Only proceed after Phase 3 proves clean latency, zero ray-arbitration edge cases, and full `playtest` coverage.

- Move `WristMenuPanel`, `Keyboard`, `WristToastStack`, and `VrcTofuPromptOverlay` into a single `chromeUi` worker actor.
- Sync `windowLayerMode`, `toolEditMode`, `workspaceLayoutStore`, and `toastStore` via `PostMan` messages.
- `webxr` (`workspace`) shrinks to pure 3D displays, grab/snap/carry, lasers, and shared-scene multiplayer — small V8 heap, zero Yoga/MSDF stalls, minimal `useFrame` count.

---

## Verification & Success Criteria

1. **Unit tests:**
   - `classes/overlaySceneMerge.test.ts`: asset ID isolation, `rootIndex` / `depthPanelIndex` / `surfaceId` remapping, single-source zero-copy fast path, `REMOVEOVERLAYSOURCE` cleanup.
   - Coarse ray arbiter tests: nearest-quad occlusion across 2 sources, grab-lock persistence, synthetic leave on handoff.
2. **Playtests (`deno task playtest`):**
   - `smoke`, `judder --hz=90`, and `stress --hz=90` all pass with multi-source multiplexing active.
   - `settings-open-close` cold-mount stall on `webxr` (`workspace`) drops from **~44 ms → 0 ms** (all mount work happens off-thread in `settingsUi`).
3. **Live VR flight recorder (`GETFRAMEDROPS`):**
   - Opening Settings for the first time records **0 dropped frames** on `webxr`.
   - `settingsUi` allocates **0 KB/frame** while closed or unhovered.

---

## Open Questions (Decide Before Starting Each Phase)

1. **Where should the coarse ray arbiter live?**
   - *Option A:* Inside `overlayRenderOwner` (already has fresh 120 Hz OpenVR rays + all `ui.surfaces` quads, zero extra IPC hop for pose data).
   - *Option B:* In a small host-process actor or `webxr` (keeps `overlayRenderOwner` purely a renderer, at the cost of sending surface bounds back to the host).
2. **How should `settingsUi` boot?**
   - *Lazy on first open* (saves ~40 MB RSS if user never opens Settings, ~300 ms first-open latency off-thread) vs *background warm-start 2 s after boot* (instant first open, always uses ~40 MB RSS).
3. **How should `utils/playtest.ts` inspect multi-actor scenes?**
   - Keep `playtest` able to query/click UI across both `webxr` and `settingsUi` (either by routing `findObject` / `click` via the merged IR + ray arbiter, or letting `playtest` target actors by name).
