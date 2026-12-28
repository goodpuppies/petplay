# Case study: VRChat support as a mod

Status: in progress, 2026-12-10. Part of the [modloader plan](./README.md). See
[Progress](#progress) for what has moved.

Everything PetPlay knows about VRChat should be a mod: a built-in one, shipped in the binary and
loaded through the same loader as any other mod. Nothing requires VRChat to be hard-wired into
the core, and other social VR platforms (Resonite, ChilloutVR, …) will want the same kind of
support later. VRChat is also the largest and most deeply integrated piece of PetPlay. If it can
be a mod, the loader is proven on real code, and its rough edges show where the core still
assumes one particular game.

## What "VRChat support" is today

About 20k lines of TypeScript, plus the Unity projects in `unity/` (`PetPlayDepth`,
`PetPlayOrigin`) and a set of probes in `utils/vrchat*`:

| Area | Code | What it does |
|---|---|---|
| Sessions and identity | `petplay/peers.ts`, `classes/peerIdentity.ts` (both neutral now), `mods/system/vrc/vrchatPresence.ts`, `mods/system/vrc/logParser.ts` | reads VRChat's log for the current instance and its members, joins a stageforge topic per instance, runs the identity handshake, keeps TOFU trust keyed by VRChat user id |
| World coordinates | `classes/worldOrigin.ts` (neutral), `mods/system/vrc/origin/`, `mods/system/vrc/worldOrigin.ts`, `unity/PetPlayOrigin` | the transform between VRChat world space and OpenVR Standing space; shared displays are placed in it |
| OSC | `classes/oscQuery/` (generic OSC/OSCQuery), `mods/system/vrc/oscLink.ts` | OSCQuery discovery, the VRChat link, avatar parameters |
| Camera | `mods/system/vrc/oscLink.ts`, `classes/vrcCamera*.ts`, `classes/environment/vrcCameraStore.ts` | VRChat's stream camera pose, calibration, the recording layer |
| Depth and lighting | `classes/vrchatDepth/` (54 files, ~7.9k lines), `petplay/vrchatDepth.ts`, `unity/PetPlayDepth` | VRChat's depth decoded from an avatar shader, occlusion, world lighting, light volumes, shadows |
| Movement | `mods/system/vrc/origin/jumpModel.ts`, `characterSim.ts`, `locomotion.ts` | predicting the player's movement in VRChat |
| UI | `peerTrustPromptOverlay.tsx`, settings Camera page, wrist camera page | trust prompts, camera controls |

### How deep it goes

Core files that import VRChat modules:

- **`petplay/main.ts`** creates `cameraOrigin` and `vrcPeers` unconditionally in
  `createSupervisedScene`, creates `vrchatDepth` on demand, and lists them in the client actor
  registry.
- **`petplay/webxr.ts`** imports about 19 VRChat modules (depth, camera, trust store, origin).
- **`petplay/desktopView.ts`** imports 13 `vrchatDepth` modules, plus the camera calibration.
- **The renderer itself**: `classes/webxrRaythreeRaylibRenderer.ts` imports `vrchatDepth`'s
  environment lighting, light volumes, shadow frustum and foreground. `webxrRaythreeScene.ts`
  imports the camera calibration and the depth debug view.
- **The scene**: `classes/environment/scene.tsx` imports six (trust prompt, camera store, depth
  surface and debug store, origin transform). Objects carry a `vrcCameraHidden` flag in
  `userData`.
- **Shared space**: `displayShare.ts`, `householdDesktops.ts`, `overlayRenderOwner.ts`,
  `remoteDisplayFeeds.ts`, `workspaceDisplays.ts` and `peerProbe.ts` all use
  `vrcOriginTransform` (now the neutral `classes/worldOrigin.ts`).
- **UI and CLI**: the settings window and wrist menu import the camera store, and
  `petplay/client.ts` has VRChat commands (`vrc`, `vrcdepth`, `camera`, peer trust).

## What the core keeps

The principle from the modloader plan still holds: no mod API. But the core has concepts that
today exist only under VRChat's name. They need game-neutral names and homes in the core, so
that a VRChat mod and a later Resonite mod each provide them. These are ordinary PetPlay
modules and actors that mods import, not an API layer on top.

| Core concept | Today | A game mod provides |
|---|---|---|
| **Session**: who is in the same place as me, and under which ids | inside `vrcPeers` | a session id (VRChat instance), the member list, the platform's user ids |
| **Peers**: topic per session, identity handshake, TOFU trust | inside `vrcPeers` | nothing: generic once the session is input. Trust is keyed by `(platform, userId)` |
| **World frame**: the transform between the game's world and Standing space | `vrcOriginTransform`, `VRCOrigin` | the live transform, and the handedness and units of its world |
| **Environment inputs to the renderer**: depth, lighting, light volumes, shadows, foreground mask | `vrchatDepth` modules imported by the renderer | the data, through renderer inputs with neutral names |
| **Spectator camera**: a camera pose that a stream layer renders from | `cameraOrigin`, `vrcCameraStore` | the pose. `vrcCameraHidden` becomes a neutral "hidden from spectator cameras" flag |

Splitting `vrcPeers` is the clearest example. Most of it (topics, the ML-DSA handshake, trust,
the shared-scene manager it owns, peer patches) has nothing to do with VRChat. Only its session
source does: the log parser and the instance id.

## Contribution points the core is missing

Moving VRChat out shows where the core has a hard-coded list that a mod would need to add to.
Each becomes a registry that the core's own entries also use. Again, this is internal
refactoring, not a mod API:

- settings categories (`CATEGORIES` in `settingsWindow.tsx`);
- wrist pages and the buttons that open them (`wristMenu/ui.tsx`);
- actors created at boot (`createSupervisedScene` in `main.ts`) and the client actor registry;
- `petplay` CLI commands (`client.ts`);
- children of the scene root;
- renderer environment inputs (above).

The modloader's first phase needs most of these anyway: a mod that adds a panel needs somewhere
to put it.

## Built-in mods

The VRChat mod ships inside the binary, under `mods/vrchat/` or similar, so loading it uses a
`file:` URL into the embedded snapshot. That path is already known to work (`utils/build.ts`
embeds PetPlay's own sources). It loads by default and can be turned off. Whether it activates
only when VRChat is detected (its log directory or process) is a later question; today the
VRChat actors start regardless.

A Resonite mod would ship the same way, or start as an outside mod and be adopted later.

## Order of work

Least coupled first, so each step is useful on its own. All of it depends on mod actor lifecycle
(ownership, attach scope, registry) from [execution-contexts.md](./execution-contexts.md).

1. **Camera and OSC.** Already behind the `camera` feature flag, with its own actor and pages.
   Moving it out forces the first contribution points (a settings category, a wrist page, a
   boot actor) and the neutral spectator-camera flag.
2. **Sessions and peers.** Split `vrcPeers` into a generic peers actor and a VRChat session
   source. Trust records move to `(platform, userId)`, with a migration of `vrc-trust.json`.
3. **World frame.** A core world-frame store that shared displays and remote feeds use, with
   the VRChat mod writing the transform.
4. **Depth and lighting.** Last: the deepest coupling, inside the renderer and `desktopView`.
   The depth-block decoder, window capture and lighting move into the core as renderer inputs
   (the block format is PetPlay's own). What is left (layout over OSC, scale, Unity coordinate
   conventions) moves into the mod. See [execution-contexts.md](./execution-contexts.md).
5. **Movement models**, and whatever is left in `webxr.ts`.

When `main.ts`, `webxr.ts`, the renderer and the scene no longer import anything named `vrc*`,
the extraction is finished. A lint rule can then keep it that way.

## Progress

**Step 1, UI (2026-12-10).** `mods/system/vrc/` exists and holds VRChat's UI:

- the settings window's **Camera** and **OSC** categories (`cameraPage.tsx`, `oscPage.tsx`).

The core no longer imports them. `mods/system/vrc/mod.ts` adds them with `mod.shell.addSettingsPage`,
and the shell imports each page in the worker that draws the settings window. Camera controls are deliberately in Settings only: the wrist
CAMERA page (unreachable, since the wrist's Settings tile opens the settings window) and the
"Camera layer on · synced" line on the wrist face were removed. Turning the mod off in
Settings → Mods removes all of it. A user copy in the user mods folder with the id `vrc` replaces
the built-in one.

Still in the core, so a copy of the mod cannot change them yet:

- the actors `cameraOrigin`, `vrcPeers`, `VRCOrigin` and `vrchatDepth` (needs mod actor
  lifecycle, [execution-contexts.md](./execution-contexts.md));
- `vrcCameraStore` and the camera tracker in `webxr.ts`, which the mod's pages read;
- the trust prompt, world-origin transform, depth and movement code.

## Open questions

- ~~Whether game mods need to load into several processes.~~ No: see
  [execution-contexts.md](./execution-contexts.md). A mod's entry starts its own actors anywhere;
  renderers take neutral inputs instead of mod code.
- How trust behaves across platforms: is one person on VRChat and on Resonite one peer or two?
  Probably two, keyed by platform, until there is a reason to link them.
- Whether the world frame belongs to a session, so that two people in the same VRChat instance
  share it, or to the local player only.
- Where the Unity projects live once VRChat support is a mod: in the mod's folder, or in
  `unity/` as now.
