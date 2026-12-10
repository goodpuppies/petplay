# Where mod code runs

Status: analysis, 2026-12-10. Part of the [modloader plan](./README.md), answering the open
question from [vrchat-as-a-mod.md](./vrchat-as-a-mod.md): VRChat code runs in several processes
and threads today, so does the modloader need to load mods into all of them?

**Short answer: no.** The loader loads one entry module. That entry starts actors wherever it
needs them, which stageforge already supports, including in release builds (tested below).
The real work is elsewhere:

1. **Lifecycle for mod actors:** supervision, OpenVR attach and detach, teardown, hot reload.
2. **Renderer inputs with neutral names,** fed by messages.
3. **The depth-block decoder moving into the core.** It is PetPlay's own format, not VRChat's.

Loading mod code into renderers is only needed later, if ever.

## Where VRChat code runs today

| Context | Kind | VRChat code there |
|---|---|---|
| host process, worker threads | actors | `vrcPeers`, `cameraOrigin` (`VRCOriginCamera.ts`), `VRCOrigin` (only while OpenVR is attached) |
| `webxr` worker | scene, raylib overlay renderer | scene components (trust prompt, camera store, depth surface), `headsetDepthSource.ts` on the render thread with raylib's GLX context current, `sync`, `voxelMap`, lighting |
| `vrchatDepth` process | actor (`worker: "process"`) | window capture through ffmpeg (`windowStream.ts`), decoding, block calibration, layout and fit; it starts its own `desktopView` |
| `desktopView` process | raylib renderer in its own window | `gpuWindowCapture`, `gpuDepthSource`, `foreground` shader, lighting, light volumes |
| desktop tool process | capture lease | `captureWorker.ts` |
| `displayOverlayHost` process | overlays, capture, input | none |

## Three kinds of mod code

How code attaches to a context matters more than which context it is:

**A. Actors.** Code that runs in its own actor, talking by messages. A mod creates these with
`PostMan.create(url, …)`, in a thread or with `{ worker: "process" }`, as PetPlay does for its
own actors. This needs nothing from the loader. Tested with deno 2.9.8 compiled builds:

| Test | Result |
|---|---|
| Compiled host does `new Worker(fileUrl)` on a mod file outside the binary | **Works.** The bare import resolves through the embedded import map, and relative imports work. |
| Compiled host `import()`s a mod file outside the binary (earlier test) | **Works,** with module instances shared with the host. |

A child process in a compiled build re-executes the same binary and imports by `href`
(`classes/childModule.ts`), which is the same mechanism as the second test. Still to check in a
real release build: `PostMan.create` on a mod URL in a thread and in a process.

**B. Scene components.** React components mounted in the `webxr` scene. Covered by phase 1 of
the modloader plan.

**C. Code inside someone else's frame loop or GL context.** This is where the problem really
is. It applies to `headsetDepthSource.ts` and the `foreground` shader, which run on the
renderer's thread with its GL context current, and to the lighting code the raylib renderer
imports.

## Kind C for VRChat: most of it isn't VRChat code

Classifying the VRChat code that runs inside renderers:

| Code | Really about | Where it belongs |
|---|---|---|
| `environmentLighting`, `lightVolumes`, `shadowFrustum` | spherical-harmonics probe volumes, a directional light with a shadow map | **core renderer features.** Only the data comes from VRChat |
| `lighting.ts` (reading the lighting record out of the block) | VRChat's data | the mod's actor, which sends neutral lighting data |
| `gpuWindowCapture` | a game window as a GL texture in the current context | **core**: a platform capability, not tied to any game |
| `format.ts` (~1k lines), the `foreground` decode shader, `headsetDepthSource` | the depth block: PetPlay's own encoding, written by PetPlay's own avatar shader (`unity/PetPlayDepth`) | **core**: a "depth block in a window" protocol |
| block layout over OSC, VRChat's playspace scale, Unity coordinate conventions (`sync.ts`) | VRChat | the mod |

The depth block is the key finding. VRChat only hosts the shader; the format belongs to PetPlay.
Another platform that allows custom shaders on avatars could write the same block and reuse the
core decoder unchanged. A platform that doesn't would supply depth some other way, as data.

So for VRChat, **no mod code needs to run inside a renderer**, provided the renderer has neutral
inputs:

- **a depth source:** a window running the depth-block protocol (decoded in the renderer's own
  context by core code), or depth supplied as data by message;
- **lighting:** probe volumes, a directional light, shadow parameters;
- **a foreground mask;**
- **spectator camera pose and hidden-object flags** (from [vrchat-as-a-mod.md](./vrchat-as-a-mod.md)).

`desktopView` already receives its depth actor by message (`depthTarget` in
`startVrcCameraView`). Its coupling is in its imports of decoding and sync code, which move to
the core as above.

## If a mod ever does need code inside a renderer

A new GPU effect, or a depth encoding that must be decoded on the GPU without copies, would need
renderer extensions: the core keeps a list of module URLs and sends it to every renderer
instance (the `webxr` overlay and each `desktopView`). Each instance imports the modules in its
own context and calls them with its renderer. This would be another registry, like settings
categories.

Reasons to put it off until a mod actually needs it:

- Extensions are tied to one renderer implementation (raylib today). The browser `SceneView`
  cannot import Deno modules, and scene stream adds more renderers. Data inputs work with all
  of them.
- Code inside the render loop is where a mistake costs frames for the whole headset.

## What the loader must do for actors: lifecycle, not loading

PetPlay's own actors get supervision from `main`: they are created at boot or on OpenVR attach,
restarted or reattached when the runtime is lost, torn down in order on shutdown
(`PREPARESHUTDOWN`), and hot-reloaded with `__SNAPSHOT__`/`__RESTORE__`. A mod's actors need the
same, or a game mod is less reliable than the code it replaces:

- **Ownership.** Actors a mod creates belong to that mod. Unloading the mod stops them, and
  `main` supervises them like its own.
- **Attach scope.** Some actors exist only while OpenVR is attached (`VRCOrigin` today). A mod
  needs to start them on attach and lose them on detach, as `main` does in
  `attachOpenVrRuntime` / `detachOpenVrRuntime`.
- **Registry.** Mod actors appear in the client actor registry and the control plane's
  `GETREGISTRY`, so tools and other mods can find them by name.

This is a refactor of `main.ts`, which today wires its actors by hand. The VRChat extraction
forces it: `cameraOrigin`, `vrcPeers` and `VRCOrigin` are created in `createSupervisedScene` and
in the attach path.

## Effect on the plan

- **Modloader phase 1** stays as it is: one entry module per mod, loaded in the `webxr` worker.
- **Add a phase** for mod actor lifecycle (ownership, attach scope, registry), before the
  VRChat extraction starts.
- **The VRChat extraction's depth step** becomes: move the block decoder, window capture and
  lighting into the core as renderer inputs, then move what is left (layout over OSC, scale,
  coordinate conventions) into the mod.
- **Renderer extensions** are left out until a mod needs one.
