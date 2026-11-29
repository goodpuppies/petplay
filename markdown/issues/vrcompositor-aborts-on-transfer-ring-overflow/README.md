# vrcompositor aborts with "Vulkan transfer ring buffer overflow"

Status: in progress — experimental layer workaround deployed 2026-11-29; long-term stability open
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

- The transfer allocation is 256 MiB (`0x10000000` bytes; checked end `0x0fffffff`), base `this+0x448`, running offset `this+0x460`.
  The offset is a linear allocator: it is not reset per frame (only at init, `0x416e58`,
  `0x417c8f`).
- Image uploads (`0x412ac0`) wrap: if offset + size passes 256 MiB they wait for the GPU, log
  "Ring Buffer Wrapped!" (not written to the log files) and restart at 0 (`0x412ba5`–`0x412bc1`).
- Buffer uploads (`0x410f80`, reached through vtable wrappers `0x411200/0x411310/
  0x411420/0x411460`): sizes ≤ 0xffff that are multiples of four go through
  `vkCmdUpdateBuffer` without the ring; larger or non-inline-aligned sizes use
  the ring with **no wrap** and assert if offset + size passes its checked end
  (`0x411050`–`0x4111dd`, line 0x157e = 5502).

So a crash is the moment cumulative ring traffic crosses 256 MiB and the crossing upload is a
buffer using the ring path. Whatever pushes many bytes through the ring makes it likely: before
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
the same way). At that observation, `monitor.sh` (here; launched as `petplay-vrc-ring-monitor.service`, log in
`_scratch/vrc-ring/monitor.log`) recorded every ring upload with size, offset and user stack, to
catch what starts the traffic.

## 2026-11-29 follow-up: diagnosed and guarded

The [complete two-crash report](../../steamvr-linux-crash-workarounds.md) contains
exact target/hash information, implementation, tests, limits and deployment steps.
It also distinguishes the separate descriptor-allocation segfault, tracked
[here](../vrcompositor-exhausts-descriptor-pool/README.md).

- A captured abort was a 2315040-byte upload at offset 268269148, with only
  166308 physical bytes left. Parent caller `+0x1b7bdd`, through helper
  `+0x1f234c`, is associated with SteamVR floor lighting by the earlier RE.
- The same large uploads recur **with no PetPlay processes running**. PetPlay
  is not a proven prerequisite. The earlier overlay correlation must not be
  treated as the root-cause conclusion.
- The canonical local SteamVRLinuxFixes checkout has a separate default-OFF
  `STEAMVR_LINUX_FIXES_TRANSFER_RING_GUARD` option. Recognized, aligned overflowing
  uploads are split through the original <=65532-byte inline update path with
  original data, offsets and flags. It never resets ring memory.
- At 20:57:05.374 EET, SteamVR's floor with PetPlay off produced a live guarded
  71100-byte upload at offset 268435412. SteamVR survived and its original
  image path later wrapped the ring. The 2315040-byte fallback passed offline
  and headless RADV testing; the observed live intervention was 71100 bytes.
- Offline data/boundary/signature tests, ASan/UBSan, and the 2.3 MB GPU test pass.
  This is crash avoidance for eligible uploads, not proof that every stall or
  compositor failure is fixed. Additional inline storage/barriers can cost time.

## Open

- Which scene/resource changes produce sustained floor and other ring traffic.
- Long-term stability and the fallback's performance cost on other workloads.
- A proper buffer wrap implementation must prove that recorded, pending and
  submitted work no longer references overwritten staging bytes. A queue-idle
  wait alone does not establish that for unsubmitted command buffers; the old
  suggestion that simply adding a wrap would fix it outright was too strong.
- `probe.sh` and `monitor.sh` are historical, fixed-build investigation tools.
  Check code signatures, tracing ownership and cleanup before using them on a
  current system; they are not required to install either guard.

## Source revision

Implementation, tests and the matching detailed report are in local
SteamVRLinuxFixes commit `cb9cba2054de0117308ac10614bbc23d1be00955` on
`local/steamvr-2.18`. This is a local commit reference, not a published upstream
release. PetPlay ships only this documentation; its runtime is unchanged.
