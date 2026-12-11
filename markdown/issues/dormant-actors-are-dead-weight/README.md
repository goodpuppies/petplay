# Dormant actors and unreachable code

Status: open (actors deleted; unwired code inside live files remains)
Track: stability-performance

Deleted 2026-12-11: the actors with no `PostMan.create` call site (`webxrOverlay`,
`frameUpdater`, `webUpdater`, `webUpdaterDirect`, `controllers`, `laser`, `OSC`), the
`CefCap`/`WebCapturer`/`IpcCapturer` clients they pulled in, `classes/getvrcpos.ts`, and the
unimported `spatialHitbox.tsx`, `transformStabilizer*.ts`, `webxrSdlDebugWindow.ts`,
`webxrStereoProcessor.ts`, `workspaceOutputOrder.ts`, `classes/JSON.ts` and `testscclass.ts`.

Still unwired, inside files that are live: `control` spatial nodes (deleted by
`reconcileDisplayControls`, `addControl` has no callers), `RoomWireBox`, the keyboard
`latestControllerData` intake, webxr's `controllerActor` pump (always `null`), and likely
`patchRendererToXrPoseOnly`. Removing these means editing webxr/webxrhost, so do it with
PetPlay stopped.

Source: `docs/ARCHITECTURE.md` §9.
