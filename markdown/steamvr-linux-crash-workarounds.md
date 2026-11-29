# Two SteamVR Linux compositor crash workarounds

Investigation and first deployment: **2026-11-29**. Status: experimental workarounds,
locally tested and installed; sustained stability and upstream fixes remain open.

This report describes two independent SteamVR 2.18.4 failures: a transfer-ring
assertion, and descriptor-pool exhaustion followed by a null descriptor update.
Both can leave the headset black and both occurred on the same machine. They
require different interventions. A segfault whose instruction pointer is inside
RADV is not, by itself, evidence of a RADV defect.

The implementation lives in the local `SteamVRLinuxFixes` fork, on branch
`local/steamvr-2.18`. This report is also copied into PetPlay's `markdown/` for
people investigating similar SteamVR Linux crashes. The changes were committed
locally; this document does not imply an upstream release or published patch.
PetPlay does not install or enable either workaround automatically.

## Update: both failures need the legacy renderer (2026-11-29 22:45)

Both failures are in SteamVR's **legacy `CVulkanVRRenderer`**. They were only
reachable because `"useFacetRenderer": false` had been set in
`steamvr.vrsettings`. An agent set it on 2026-11-27 as a temporary Steam Link
experiment, and it was never reverted. The compositor then logged
`Using Vulkan Renderer` instead of `Using Facet Renderer`.

- **Source finding.** The code involved sits inside the legacy renderer in
  the 2.18.4 executable: transfer-ring creation (log string referenced at
  0x417c9a in `CVulkanVRRenderer` init at 0x4178a0), the ring buffer/image
  uploads (0x410f80, 0x412ac0) and the descriptor allocation return
  (0x419ee9). When `useFacetRenderer` is true or unset, the main renderer is
  Facet. A `CVulkanVRRenderer` is then created only inside the startup
  "GPU speed" measurement.
- **Live finding.** After restoring Facet and restarting SteamVR, the log
  shows `Using Facet Renderer`. The only `Initializing CVulkanVRRenderer` falls
  between `Begin GPU speed` and `End GPU speed`. VRChat ran, and the ring guard
  logged no inline-fallback interventions. In the legacy session before,
  fallbacks happened within seconds.
- **The same setting caused async reprojection misses.** SteamVR requests
  REALTIME priority only for its compute queue; the legacy renderer never
  submitted to that queue. The user reports that head movement is fixed after
  switching back to Facet.

**Practical consequence:** the primary fix is to leave `useFacetRenderer` at
its default (true). The two guards remain harmless safety nets: their code
signatures are still recognised and they stay enabled. With Facet they are
expected to act only during the brief GPU-speed renderer, if at all. The rest
of this report still describes the legacy-renderer defects accurately. Those
defects remain real for anyone who forces the legacy renderer. Sustained
Facet-session stability has not yet been measured.

## Scope and binary identity

The verified target is SteamVR public 2.18.4, build 25998080, with a compositor
dated 2026-10-22. Its executable SHA-256 is:

```text
ebdffa9a8309d9596201cb385ceded35b71a1f16fb8f123fc0196c245cb8186c
```

The observed GPU was an RX 7900 XTX, RADV NAVI31, with Mesa 26.2.6. The RADV
library build ID used for core-field reconstruction was:

```text
188dcf098f4e0c0a994639d9d847efa5c2c03073
```

The headset was a Bigscreen Beyond 2e running at 75 Hz. These are the tested
conditions, not proof that the faults are limited to this GPU or headset. The
code defects are in SteamVR's upload/allocation paths. Other driver versions
can have different pool internals, crash offsets or failure behavior.

Addresses below are **executable virtual addresses**, before adding the runtime
ASLR load bias. In this exact executable's text mapping, file offset = vaddr -
0x1000. Do not reuse that relationship on another build without checking its ELF
program headers. Driver offsets are relative to the identified RADV library.

The guards are version-specific and default OFF at build time. They check the
actual machine-code sequences before enabling behavior changes. A SteamVR update
can legitimately disable them. An executable hash is useful provenance; the
current implementation gates on the checked code, offsets and match counts,
rather than comparing the whole-file hash at runtime.

## Recognizing the two failures

| Failure | Strong evidence | Intervention |
| --- | --- | --- |
| Transfer-ring overflow | `Vulkan transfer ring buffer overflow; transfer size N!`, assertion at `vulkanrenderer.cpp:5502`, upload end beyond the checked ring limit | Redirect an eligible overflowing upload through the existing inline-update path |
| Descriptor exhaustion | Allocation failure at `vulkanrenderer.cpp:3489`, full 200-set pool, then null `dstSet` passed to descriptor update | Enlarge the recognized pool's set limit and every descriptor budget together |

Neither guard addresses a DisplayPort/USB link loss, `VK_ERROR_SURFACE_LOST_KHR`,
a watchdog timeout, a shutdown-only SharedResourceManager fault, or every possible
allocation error. Preserve the initiating failure and its timestamp before
classifying a later shutdown crash.

## Failure 1: buffer upload crosses the transfer ring

### Recovered mechanism

SteamVR has a shared 256 MiB staging allocation. The checked end value is
`0x0fffffff` (268435455), while the allocation's physical size is `0x10000000`
(268435456). Keeping those two quantities distinct matters at the last byte.
The ring base is at renderer `this+0x448`; the running offset is at `this+0x460`.
It is not reset each frame.

The image upload routine at `0x412ac0` has an existing wrap path. The buffer
upload routine at `0x410f80` selects between:

- Inline `vkCmdUpdateBuffer` for sizes at most 65535 bytes that are multiples
  of four.
- Ring-backed upload for larger sizes, or sizes failing the inline alignment
  check. This path checks the end and asserts instead of wrapping.

The original size dispatch and inline block are checked at function+0xbc and
function+0x1b0. The buffer's ring-offset load and limit comparison, and the image
routine's ring-offset load/reset, are independently checked before hooking.

A concrete abort captured an upload of **2315040 bytes** beginning at offset
**268269148**. Only 166308 physical bytes remained. The diagnostic caller pair
was helper `+0x1f234c` with parent `+0x1b7bdd`; prior reverse engineering associates
that parent with floor lighting (`DrawLTCQuadLighting`). The exact higher-level
state that makes these uploads frequent remains incompletely understood.

### Why PetPlay is not an established prerequisite

Earlier observations correlated ring traffic with PetPlay overlays and the old
GL desktop-texture path. That was useful for finding the failure, but does not
establish PetPlay as its necessary cause. A later session with **no PetPlay
processes** still produced repeated 2315040-byte uploads from the same floor
caller. Closing VRChat exposed SteamVR's floor and made it easier to observe the
ring filling. Dashboard and other upload sources can contribute too.

Reducing overlay traffic can change how quickly the failure appears without
repairing the buffer uploader's missing wrap behavior.

### Implemented workaround

`transfer_ring_guard.hpp` supplies the eligibility checks and chunking helper;
`diagnostics.cpp` integrates it into the existing upload hook. It activates only
when the original upload would cross the verified limit and all of these hold:

- Current offset is within the recognized ring range.
- Upload size is nonzero and would use the ring.
- Destination offset, size and source address are four-byte aligned.
- Source is non-null; advancing source and destination cannot overflow their
  integer/address representations.

For eligible uploads the hook invokes the original buffer-upload trampoline
repeatedly, with chunks of at most **65532 bytes**. This is the largest multiple
of four below SteamVR's own 65535-byte inline cutoff. Each chunk preserves the
renderer, destination buffer, source bytes and flags, advancing both offsets by
exactly the bytes already recorded. The original routine supplies its existing
inline Vulkan command and pre/post barriers. Uploads that fit follow the normal
path. Unsupported inputs retain SteamVR's original behavior, including a possible
assertion; the workaround does not invent a recovery for unknown inputs.

Vulkan itself allows up to 65536 bytes in one `vkCmdUpdateBuffer`, with four-byte
size/offset alignment. Source data is copied into command-buffer storage while
recording, so it need not remain alive until GPU execution. Splitting into many
updates is permitted but has storage/allocation overhead and is discouraged as a
normal bulk-upload strategy. Here it is an exceptional fallback. See the
[Khronos command reference](https://docs.vulkan.org/refpages/latest/refpages/source/vkCmdUpdateBuffer.html).

### Why this does not reset the ring

Resetting the offset, even after a queue-idle wait, does not establish that every
recorded but unsubmitted command has stopped referencing the old staging bytes.
Reusing those bytes prematurely could replace a deterministic assertion with
GPU data corruption. The guard leaves ring ownership and wrap decisions to
SteamVR's original code. An original image upload can still wrap it later.

The fallback can add CPU work, command-buffer storage and repeated barriers. It
is not a GPU-headroom optimization, and preventing an abort does not prove that
a reported freeze or stall is fixed. The ring can stay near its limit and cause
multiple inline fallbacks before an original image wrap.

### Checks and first live intervention

The buffer and image prologues must each have one match; the expected offsets,
ring instructions, fixed function vaddrs, and complete inline dispatch signature
must also match. Unknown signatures leave the behavior change disabled.

Offline tests cover ring boundaries, arithmetic overflow, alignment, null source,
unsupported inputs, copied contents, destination prefix/suffix sentinels, source
and destination offsets, and flags. They include the 2315040-byte crash upload
and a 71100-byte upload. Tests against the target executable accept its inline
signature and reject all truncations and all 63 individual signature-byte
mutations. The offline suite also passed ASan/UBSan.

A headless RADV test uploaded **2315040 bytes in 36 chunks**, overwrote the CPU
source before submission, and verified the resulting GPU-accessible bytes and
untouched sentinels. This checks the fallback's data ownership and chunking;
it is not a complete compositor synchronization test.

At **20:57:05.374 EET on 2026-11-29**, with the SteamVR floor visible and PetPlay
off, the guard intercepted **71100 bytes at offset 268435412**. There were only
44 physical bytes left, or 43 below the original checked end value. The caller
pair was `+0x1f234c <- +0x1c57e3`. The compositor survived, and its original image
upload path subsequently wrapped the ring. This is a live overflow intervention.
The particular 2315040-byte fallback is covered by offline/GPU tests; it was not
the upload caught in this first live intervention.

## Failure 2: fixed descriptor-set pool becomes full

### Crash and allocation chain

Two retained RenderThread SIGSEGV cores crashed at RADV `+0x13fbeb`, accessing
address 0x40 with a null descriptor-set object. SteamVR had constructed descriptor
writes with `dstSet = VK_NULL_HANDLE` and called descriptor update. In the inspected
call site, four writes used that invalid output.

Persistent stderr contains `Fatal: VkResult is "UNKNOWN_ERROR"` at
`vulkanrenderer.cpp:3489` at both crash timestamps. Disassembly identifies the
allocation call at `0x419ee7` and its result check at `0x419ee9`. The failure
branch logs the result but continues into descriptor-write construction and
update instead of stopping or recovering. `UNKNOWN_ERROR` is SteamVR's textual
formatting here, not proof of the numeric `VK_ERROR_UNKNOWN` result.

Both cores contained **200 allocated sets in a pool with maxSets 200**. Walking
RADV's set-object list found exactly 200 entries. Backing descriptor storage was
246400 bytes, with **223424 and 223392 bytes still free**, respectively. The
limiting resource was set slots, not total GPU VRAM or exhausted backing bytes.

The core dispatch resolves allocation directly to RADV `+0x13f4c0`. The exact
installed instructions at `+0x13f5b0` compare the pool's entry count/max count
(fields +0xb0/+0xb4); equality reaches the return of **-1000069000**,
`VK_ERROR_OUT_OF_POOL_MEMORY`. This numeric failure is **reconstructed from the
core and driver code**, not a captured live failing return. Successful live
allocation traces validate the observation site but do not retroactively record
that failing return.

[Khronos documents separate set-count and descriptor-type limits, and null
outputs on allocation failure](https://docs.vulkan.org/refpages/latest/refpages/source/vkAllocateDescriptorSets.html).
[Mesa 26.2.6 RADV source](https://gitlab.freedesktop.org/mesa/mesa/-/blob/mesa-26.2.6/src/amd/vulkan/radv_descriptor_set.c)
agrees with the compiled check. The entry-count check dates to June 2022 and is
also present in the examined 25.3.0, 26.1.0 and 26.2.0 sources; it is not a newly
introduced Mesa 26.2.6 limit.

### Cache ownership and unresolved trigger

SteamVR's renderer vector at +0xf08/+0xf10 holds 0x188-byte render-state records.
The descriptor set is at record+0x168, the layout at +0x178. In one core all 200
live sets match cache entries; in the other, 194 match cache entries and six match
a deferred-cleanup slot. Each set has a distinct layout object, with only seven
distinct layout-content hashes. That suggests pressure or duplication in cached
states, but equal layout contents can accompany different descriptor contents
and are not proof of redundant states.

Cleanup at `0x411bf0` queues sets for deferred release; resource invalidation can
remove individual entries around `0x419200`. A small live resize showed both
allocation and freeing. Thus a simple unbounded leak is **not proven**. The
cache-key tag at record+0x160 is compared for equality; treating it as a frame
age was an exploratory interpretation that was rejected.

A correct cache-policy fix needs to understand invalidation and command-buffer
lifetimes. Freeing cached sets or resetting the pool indiscriminately could
invalidate descriptors still used by the GPU or pending commands.

### Implemented capacity workaround

`descriptor_pool_guard.hpp` describes the checked code and five immediate edits.
`PatchDescriptorPoolCapacity()` applies them in the layer constructor, before
SteamVR initializes its renderer. The function has its own `IsVrCompositor()`
gate. It locates the main executable's readable/executable PT_LOAD segment,
checks bounds, verifies the expected vaddr and a unique full creation sequence,
and verifies the two helper routines. It briefly makes the relevant text page
writable, changes only the five constants, clears the instruction cache and
restores RX protection. The SteamVR executable on disk is unchanged.

| Pool parameter | Original | Guarded |
| --- | ---: | ---: |
| maxSets | 200 | 1600 |
| Uniform-buffer descriptors | 1600 | 12800 |
| Sampler descriptors | 800 | 6400 |
| Sampled-image descriptors | 3200 | 25600 |
| Storage-image descriptors | 3200 | 25600 |

All quantities scale by eight. Raising only maxSets could merely move the failure
to a descriptor-type budget. These are distinct resources in
[`VkDescriptorPoolCreateInfo`](https://docs.vulkan.org/refpages/latest/refpages/source/VkDescriptorPoolCreateInfo.html).
The free-descriptor-set flag stays enabled; layout creation, allocation, cache
invalidation, deferred freeing and synchronization stay SteamVR's own.

The checked creation sequence begins at `0x417d0e` and ends just before
`0x417dd1`; helper checks cover `0x41e5a0` and `0x41e5e0`. The changed immediate
operands begin at `0x417d0f`, `0x417d1e`, `0x417d35`, `0x417d48` and `0x417d69`.
No Vulkan dispatch table is replaced by this guard.

This is **bounded headroom**, not a complete repair of cache management or error
handling. A workload reaching 1600 live sets, another descriptor budget, a
fragmented pool, or host/device memory exhaustion can still trigger allocation
failure. SteamVR's broken continuation after failure remains present.

### Validation and live startup

Offline tests verify the unique installed signature, reject every truncation and
signature-byte mutation without writes, and verify that only the five capacity
operands change. They also pass ASan/UBSan. A headless RX 7900 XTX test allocates
**1600 live sets**, each consuming 8 uniform buffers, 4 samplers, 16 sampled
images and 16 storage images. This consumes every configured category fully,
then frees/reallocates half the sets and frees all successfully.

The successful **21:27:04 EET** compositor launch on 2026-11-29 reports the guard
enabled. An independent startup uprobe captured **two successfully created pools**
with maxSets/driver limit 1600, budgets 12800/6400/25600/25600 and **1971200 bytes
of backing storage per pool**. The startup trace had zero overruns. Both pool
creations from this checked site receive the change.

An initial instrumented launch correctly rejected the patch because a startup
uprobe overlapped its matched instruction bytes. Moving the probe to `0x417dd1`,
outside the checked sequence, allowed validation without weakening signatures.
This is an instrumentation interaction worth remembering when reproducing the
check. The subsequent allocation-result probe at `0x419ee9` does not overlap it.

A short resize/restore captured 100 successful allocations, peak 117/1600, with
zero trace overruns. It did **not** demonstrate more than 200 concurrent sets in
SteamVR itself. Startup verification and a 1600-set standalone device test are
different evidence. SteamVR enabled 75 Hz and async, PetPlay reported an attached
HMD and `presentation=ok`, and the user confirmed a usable view. Long sessions
and the exact cache-pressure trigger remain to be assessed.

## Build and test both guards

Run these commands in the modified SteamVRLinuxFixes source checkout, not in
PetPlay. Dependencies include a C++14 compiler, CMake, Vulkan headers/loader and
the checkout's funchook dependency. A usable Vulkan device is needed only for
the explicit headless device tests.

```sh
cmake -S . -B build-crash-guards -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_INSTALL_PREFIX=/usr \
  -DSTEAMVR_LINUX_FIXES_REFRESH_ONLY=ON \
  -DSTEAMVR_LINUX_FIXES_TRANSFER_RING_GUARD=ON \
  -DSTEAMVR_LINUX_FIXES_DESCRIPTOR_POOL_GUARD=ON \
  -DSTEAMVR_LINUX_FIXES_BUILD_TESTS=ON
cmake --build build-crash-guards -j8
ctest --test-dir build-crash-guards \
  -R '^(transfer_ring_guard|descriptor_pool_guard)$' --output-on-failure
```

The CTest checks are offline. Pass the installed target explicitly to also test
its signatures; set `steamvr_bin` to the actual Steam library path:

```sh
steamvr_bin="$HOME/.local/share/Steam/steamapps/common/SteamVR/bin/linux64"
build-crash-guards/transfer_ring_guard_test "$steamvr_bin/vrcompositor"
build-crash-guards/descriptor_pool_guard_test "$steamvr_bin/vrcompositor"
build-crash-guards/vulkan_transfer_ring_guard_test
build-crash-guards/vulkan_descriptor_pool_guard_test
```

The refresh-only configuration retains this fork's existing refresh-selection
and wait-for-present-auto-disable patches while skipping its other timing,
event-query and Vulkan behavior hooks. The crash guards are additional explicit
opt-ins; “refresh-only” does not mean they cannot modify behavior. Neither is a
new default for upstream users.

## Deployment, verification and rollback

1. Preserve the old installed layer, manifest and exact executable identity.
   Save crash logs/core evidence before restarting; SteamVR rotates logs.
2. Fully exit SteamVR and clients that would retain its shared resources.
   Installing a library does not update a compositor that already mapped it.
3. Use the distribution's normal privileged installation policy. In this local
   deployment, a checksum-guarded installer verified the old/new libraries,
   refused installation while SteamVR processes existed, wrote a new fixed-path
   staging file exclusively, fsynced it and atomically replaced only
   `/usr/lib/libsteamvr_linux_fixes.so`. The existing implicit-layer manifest was
   retained. No Mesa/package update or on-disk compositor edit was involved.
4. Start SteamVR through its normal Steam launch environment and look for both
   enabled messages in `logs/vrcompositor-linux.txt`:

   ```text
   ring guard: enabled (opt-in build; inline path recognized)
   Descriptor pool guard: enabled; maxSets 200 -> 1600, all four descriptor counts x8
   ```

5. Check HMD refresh/async initialization and the actual view. An enabled log
   says code was recognized and changed, not that a natural overflow has occurred
   or that every workload is stable. A ring `inline fallback` message establishes
   intervention; successful pool creation/occupancy tracing establishes capacity.

Runtime switches, set in the compositor's environment **before launch**:

| Switch | Effect |
| --- | --- |
| `STEAMVR_TRANSFER_RING_GUARD=0` | Disable ring fallback, retain ring diagnostics |
| `STEAMVR_DIAG_RING=0` | Disable ring hooks, including its fallback |
| `STEAMVR_DIAGNOSTICS=0` | Disable diagnostics and its ring guard; descriptor guard remains independent |
| `STEAMVR_DESCRIPTOR_POOL_GUARD=0` | Disable descriptor capacity patch only |

A shell assignment used to invoke an already-running Steam client may not become
the launched compositor's environment. Verify the actual child environment or
use a launcher mechanism known to propagate it. To roll back reliably, fully
exit SteamVR, restore the backed-up layer using the normal installation policy,
then launch fresh. A build with both guard options OFF also removes these two
workarounds while retaining whichever pre-existing fixes were configured.

The combined library installed in the first successful session has SHA-256:

```text
98ba16453a2d9dcf528a29db585cb79c0c37692b427a31be23cf1f4d66e1f719
```

This is local artifact provenance, not an expected hash of every rebuild.
Keep local absolute backup paths and checksums in machine runbooks; the portable
procedure should not depend on another person's home directory.

## Diagnostic collection and remaining work

The layer saves per-session evidence under
`${XDG_STATE_HOME:-$HOME/.local/state}/steamvr-diagnostics/`: crash reports,
previous compositor logs, ring telemetry, hotplug observations and selected
Vulkan failure results. Important lines also go to compositor stderr. Reports
can contain process maps, device identifiers or user-specific paths: inspect and
sanitize them before sharing. Raw cores, calibration, account data, serials and
credentials are not part of this report.

For a matching descriptor crash, preserve the driver build ID and allocation
result, set occupancy, descriptor budgets, cache membership and deferred-cleanup
state. Pool field offsets above are RADV-build-specific. For a ring crash,
preserve the exact size, offset, call chain, wrap count and whether the guard
recognized the executable. Use isolated tracing instances/events, check lost
event counters and clean up only the probes you own. Older issue-folder probe
scripts are historical tools, not portable installers or version-safe probes.

Still open:

- Which scene/dashboard/resource changes push SteamVR's cache to its set limit,
  and whether cache growth is bounded over a long session.
- A source-level or equivalently validated safe cache/pool-growth policy, plus
  correct handling of every failed descriptor allocation.
- A proper buffer-upload wrap implementation with proven ownership of recorded,
  pending and submitted work, rather than an exceptional inline fallback.
- Sustained stability, fallback performance cost, and compatibility on other
  SteamVR builds/drivers. Other independent crash signatures remain separate.

Local evidence stays in the VR hub's `_scratch/descriptor-crash-2026-11-29/` and
`_scratch/gpu-deep-2026-11-29/`, with machine-specific status and rollback details
in its `PERFORMANCE.md`. Source tests are `tests/transfer_ring_guard_test.cpp`,
`tests/vulkan_transfer_ring_guard_test.cpp`, `tests/descriptor_pool_guard_test.cpp`
and `tests/vulkan_descriptor_pool_guard_test.cpp` in SteamVRLinuxFixes. This report
contains the reproducible findings without copying private cores or logs.
