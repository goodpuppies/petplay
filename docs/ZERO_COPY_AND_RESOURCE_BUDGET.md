# Zero-Copy Media & Low Resource Profile in PetPlay

PetPlay is an OpenVR overlay that runs alongside a heavy VR application (typically VRChat),
`vrserver`, `vrcompositor`, and often a wireless streamer (Steam Link, Virtual Desktop, ALVR).
Its resource budget is not just about keeping PetPlay itself responsive — **excess CPU, memory
bandwidth, or GPU queue contention inside PetPlay indirectly degrades the OpenVR compositor for
the entire VR session**, causing frame drops, latch misses, and grab/motion jitter even in
unrelated overlays (such as XSOverlay) running at the same time.

## Why overlay resource spikes break the compositor

On a 90–120 Hz headset, `vrcompositor` has an 8.3–11.1 ms frame budget to collect poses, composite
the game's stereo frame and all overlays, and (on wireless headsets) hand the result to the video
encoder. When an overlay process burns 1+ CPU cores or saturates PCIe / system memory bandwidth:

- **Scheduler preemption & lock contention:** `vrserver` (tracking + IPC) and `vrcompositor`
  compete for CPU time and kernel I/O; even brief 5–10 ms stalls push overlay transforms past the
  compositor's latch window.
- **GPU ring / copy-engine contention:** Synchronous GPU→CPU readbacks (`ID3D11DeviceContext::CopyResource`
  to staging textures) and large `glTexSubImage2D` uploads stall the GPU graphics/copy queues that
  `vrcompositor` and the game's render thread depend on.
- **Compound cost during interaction:** Grabbing or moving a display already wakes the `webxr`
  scene worker (which can no longer skip unchanged frames) and the 120 Hz carry/render loops. If
  desktop capture is also burning an entire core in the background, the combined spike pushes the
  session over the edge into visible jitter.

## Case study: Windows desktop capture (2026-12-07)

Measured on Windows 10 (`10.0.19045`), AMD Radeon RX 7900 XTX, dual 1920×1080 monitors
(stitched `3840×1281` BGRA = 19.7 MB/frame at 30 fps), Quest 2 @ 120 Hz over Steam Link alongside
VRChat:

| Stage | `petplay-screen-streamer.exe` | `displayOverlayHost` | Combined capture + host |
| --- | ---: | ---: | ---: |
| **1. Original CPU path** (WGC → CPU staging → `to_vec` → stitch + `canvas.clone()` → loopback TCP → GL upload) | 106.2% (117 MB) | 46.9% (332 MB) | **153.1%** (~1.53 cores) |
| **2. Early WGC FPS gate + zero-clone canvas** (Windows 10 ignores `MinimumUpdateIntervalSettings`, so WGC previously read back every monitor refresh) | 55.7% (100 MB) | 46.9% (332 MB) | **102.6%** (~1.03 cores) |
| **3. Windows DXGI zero-copy** (`DxgiWorkspaceCapture` GPU `CopySubresourceRegion` → `D3D11_RESOURCE_MISC_SHARED` → `TextureType_DXGISharedHandle`) | **2.1%** (37.4 MB) | **2.1%** (179.9 MB) | **4.2%** (~36× less CPU) |

For comparison, `XSOverlay.exe` on the same machine and session used **17.7%** of one core total
(because it captures on the GPU via D3D11 and submits `TextureType_DirectX` directly).

**Observed effect in VR:** Before DXGI zero-copy, grabbing and moving displays produced intermittent
jitter — and the same intermittent jitter even showed up in XSOverlay while PetPlay was running.
Switching Windows desktop capture to DXGI zero-copy dropped capture + display-host CPU by ~36× and
made display motion smooth.

## Zero-copy transport by platform

| Surface | Linux | Windows |
| --- | --- | --- |
| **Projection / UI overlay** (`overlayRenderOwner`) | DMA-BUF 3-bank visibility flip (`libpetplay_overlay_presenter.so`) | DXGI 3-bank visibility flip (`petplay_overlay_presenter.dll`) |
| **Local desktop displays** (`displayOverlayHost`) | PipeWire DMA-BUF → `glImportMemoryFdEXT` → shared DMA-BUF slot | WGC `ID3D11Texture2D` → GPU `CopySubresourceRegion` → `D3D11_RESOURCE_MISC_SHARED` → `TextureType_DXGISharedHandle` (`PETPLAY_WINDOWS_DXGI_CAPTURE=0` forces CPU fallback) |
| **Remote / household displays** (`remoteMediaOverlay`) | GPU decode → DMA-BUF | GPU decode → `TextureType_DXGISharedHandle` (`petplay/remoteMediaWindows.ts`) |
| **Local individual windows** (`localWindowOverlay`) | PipeWire / CPU | Currently CPU TCP → OpenGL (future candidate for DXGI shared handle zero-copy) |

## Rules to keep PetPlay's resource profile low everywhere

1. **Never move full-frame pixels through CPU, TCP, or stdio when a GPU handle exists.**
   Use DMA-BUF on Linux and `D3D11_RESOURCE_MISC_SHARED` / `TextureType_DXGISharedHandle` on
   Windows. Only control metadata (handle, width, height, sequence) should cross process boundaries.
2. **Gate capture rate before any GPU→CPU readback.**
   On fallback CPU paths, drop excess frames *before* staging copies or heap allocations (e.g.,
   Windows 10 does not support WGC `MinimumUpdateIntervalSettings`, so a software interval check
   at the top of `on_frame_arrived` is required).
3. **Never recreate graphics contexts on config changes.**
   Reuse the single OpenGL / D3D11 context per process across restarts; tearing down and recreating
   WGL contexts on Windows leaks hidden windows and can break SteamVR's WGL/D3D11 interop
   (`GL_INVALID_OPERATION` storms).
4. **Match SteamVR's adapter and compositor pacing.**
   Query `IVRSystem::GetDXGIOutputInfo` on Windows so D3D11 capture/decode runs on the same GPU
   SteamVR uses. Enable `timeBeginPeriod(1)` (`acquireWindowsHighResTimer`) in every Windows child
   process that paces frames, and use `IVROverlay::WaitFrameSync` rather than `setTimeout` polling.
5. **Keep hot paths quiet and allocation-free.**
   Rate-limit warnings on per-frame paths (e.g., `SendInput` failures under Windows UIPI or GL
   errors), avoid per-frame multi-megabyte clones (`canvas.clone()`), and watch `webxr` worker CPU
   when the scene changes every frame (see
   `markdown/issues/webxr-worker-saturates-when-the-scene-changes-every-frame/README.md`).
6. **Measure per-process and per-thread CPU alongside VRChat + SteamVR.**
   Do not judge smoothness solely by PetPlay's own FPS counter — verify that PetPlay's processes
   stay in low single-digit CPU % so `vrserver`, `vrcompositor`, and wireless encoders keep full
   headroom.
