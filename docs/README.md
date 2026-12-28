# PetPlay documentation

Settled documentation: how PetPlay works and how to work with it. Plans and work in progress are
in [`markdown/`](../markdown/), and the bug tracker is [`markdown/issues/`](../markdown/issues/).

## Start here

- [Architecture](ARCHITECTURE.md): the process tree, every actor and its messages, the scene and
  render split, and supervision.
- [Multiplayer](networking.md): how PetPlays find each other and share things, with diagrams, what it
  costs and where it is weak.
- [Modding](modding/README.md): writing a mod, the example mod, and how mods are loaded and
  undone.
- [Toaster](../mods/system/toaster/README.md): messages in the headset, on the HUD and in the world, for
  PetPlay and mods.

## Rendering

- [Projection overlays](rendering/projection-overlays.md): the reprojected, frame-paced OpenVR
  overlay the scene is drawn into.
- [Native overlays](rendering/native-overlays.md): UI panels as SteamVR quads.
- [R3F performance](rendering/r3f-performance.md): performance rules for the scene layer.

## Scene

- [Spatial attachments](scene/spatial-attachments.md): grab boxes, attachment slots and hinges.

## Media and capture

- [Capture protocol](media/capture-protocol.md): the native capture helper and its wire protocol.
- [Zero-copy and resource budget](media/zero-copy-and-resource-budget.md): zero-copy media and
  the low resource profile.

## Steam Frame

- [Investigation](steam-frame/README.md): the ARM64 image and QEMU results.
- [Testing](steam-frame/testing.md): experimental builds and the regression procedure.
- [Capture](steam-frame/capture.md) and [controllers](steam-frame/controllers.md).

## Security

- [VRChat peer discovery](security/vrchat-discovery.md): how peers find and authenticate each
  other, and what crosses the network.

## Development

- [Scene actors](development/scene-actors.md): apps in the scene from a folder of source, hot
  reloaded and shared with people in the instance.
- [Shared apps, under the hood](development/shared-apps.md): what the example cube really does, step
  by step.
- [Shared state](development/shared-state.md): what a shared app uses to be the same for everyone, and
  how it survives lost messages.
- [Coop development](development/coop-dev.md): two machines, peer patches, branch builds and
  `deno task coop:verify`.
- [Looking at PetPlay while working on it](development/look.md): `deno task look`, an agent's own
  instance and pictures of anything in it from any side.
- [Films](development/films.md): showing a feature from outside with moving cameras, from a script.
- [Videos of the scene](development/scene-video.md): filming a playtest or a running PetPlay, with
  its sounds, to preview a change.
- [Remote Windows testing](development/remote-windows-testing.md): verifying the renderer on a
  Windows machine.
- [Overlay checklist](development/overlay-checklist.md): features a complete overlay app needs,
  and where PetPlay stands.

## Releases

Release notes, one file per version: [`releases/`](releases/).
