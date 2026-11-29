# vrcompositor aborts with "Vulkan transfer ring buffer overflow"

Status: open
Track: stability-performance

## What happens

vrcompositor (SteamVR 2.18.4, Linux) asserts and dies:
`Assert( Vulkan transfer ring buffer overflow; transfer size N! ) vulkanrenderer.cpp(5502)`.
Crashes on 2026-11-28 (21:38, 00:22, 00:35, 00:41) and 2026-11-29 (17:31 size 173628, 17:47
size 71100, 17:57 size 71100); minidumps in `/tmp/dumps/assert_*.dmp` (the size is in their
strings). SteamVR does not always relaunch the compositor; the headset stays black until a
SteamVR restart (`deno task steamvr:restart`).

## Mechanism (static analysis, vrcompositor 2.18.4, file 2026-10-22, 5148320 bytes)

Text vaddr − 0x1000 = file offset.

- The transfer ring is 256 MiB (`0xfffffff`), base `this+0x448`, running offset `this+0x460`.
  The offset is a linear allocator: it is not reset per frame (only at init, `0x416e58`,
  `0x417c8f`).
- Image uploads (`0x412ac0`) wrap: if offset + size passes 256 MiB they wait for the GPU, log
  "Ring Buffer Wrapped!" (not written to the log files) and restart at 0 (`0x412ba5`–`0x412bc1`).
- Buffer uploads (`0x410f80`, reached only through vtable wrappers `0x411200/0x411310/
  0x411420/0x411460`): ≤ 0xffff bytes go through `vkCmdUpdateBuffer` without the ring; larger
  ones memcpy into the ring with **no wrap** and assert if offset + size passes 256 MiB
  (`0x411050`–`0x4111dd`, line 0x157e = 5502).

So a crash is the moment cumulative ring traffic crosses 256 MiB and the crossing upload is a
buffer > 64 KiB. Whatever pushes many bytes through the ring makes it likely: before
`bb853cc` the desktop overlay was a GL texture (~16.6 MB/frame through the ring), and the
crashes came 6–60 s after the desktop started.

## After a crash

The SteamVR dashboard survives the compositor and keeps submitting textures from the dead
compositor's shared-resource namespace (handle low half = that compositor's pid; 2026-11-29 all
failing handles end in `0x3b9d` = 15261, the compositor that died at 17:31). The next compositor
fails to import them every frame (`ImportSemaphore ... does not exist`, 17,789 times before the
17:57 abort; opening the dashboard at 17:56:20 added three more). Only a full SteamVR restart
clears it.

## Live evidence

2026-11-29 18:05, after a SteamVR restart, desktop on zero-copy DMA-BUF frames (`8556949`):
uprobes on both upload paths saw **no** ring traffic in 90 s (probes verified on per-frame code
the same way). `monitor.sh` (here; running as `petplay-vrc-ring-monitor.service`, log in
`_scratch/vrc-ring/monitor.log`) records every ring upload with size, offset and user stack, to
catch what starts the traffic.

## Open

- What issues > 64 KiB buffer uploads (71100 / 173628 bytes)? Candidates: per-overlay data that
  grows with PetPlay's overlay count, the dashboard, or the failed-import path.
- Which image uploads still use the ring once the desktop is DMA-BUF (SetOverlayRaw, GL
  textures from other apps, dashboard CPU paint)?
- A launcher-side patch to make the buffer path wrap like the image path would fix it outright.
