# Dormant actors and unreachable code

Status: done (2026-12-11)
Track: stability-performance

Deleted:
- the actors with no `PostMan.create` call site (`webxrOverlay`, `frameUpdater`, `webUpdater`,
  `webUpdaterDirect`, `controllers`, `laser`, `OSC`) and the `CefCap`/`WebCapturer`/`IpcCapturer`
  clients and `getvrcpos` they pulled in;
- unimported files: `spatialHitbox.tsx`, `transformStabilizer*.ts`, `webxrSdlDebugWindow.ts`,
  `webxrStereoProcessor.ts`, `workspaceOutputOrder.ts`, `classes/JSON.ts`, `testscclass.ts`;
- webxr's controller pump (`controllerActor`, `pumpControllerFrames`, the controller
  SharedArrayBuffer in `classes/controllerStateSab.ts`, the `controller-stale` crash mode), main's
  `inputloop`, `WebXRHost.setControllerData`/`latestControllerData`, the unused
  `onInProcessControllerFrame` hook, and the shadow scene's controller snapshot;
- `patchRendererToXrPoseOnly` (the real WebGPU renderer only exists when `skipWebGpuXrDraw` is
  off, and the patch only ran when it was on);
- `addControl` and `SpatialControlView`. The `control` node kind stays so old layouts still
  load; `reconcileDisplayControls` strips them.

`RoomWireBox` was already gone. `main`'s `spawn <name>` placed the overlay at
`state.inputstate`, which nothing set any more; it now places it a metre in front of the room
origin.

Source: `docs/ARCHITECTURE.md` §9.
