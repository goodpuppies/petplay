# vrcompositor exhausts its descriptor pool and updates a null set

Status: in progress — experimental capacity workaround deployed 2026-11-29; cache policy and error handling remain open
Track: stability-performance

## What happens

SteamVR 2.18.4 logs descriptor allocation failure at `vulkanrenderer.cpp:3489`,
then continues with null `dstSet` values into `vkUpdateDescriptorSets`. Two
retained cores fault in RADV at +0x13fbeb. The driver crash location alone does
not identify a driver defect. This is separate from the
[transfer-ring assertion](../vrcompositor-aborts-on-transfer-ring-overflow/README.md).

## Evidence

Both cores have exactly 200 live sets / maxSets 200, with most backing bytes
still free. Exact RADV dispatch and compiled count-limit check reconstruct
`VK_ERROR_OUT_OF_POOL_MEMORY` (-1000069000); a live failing numeric return has
not yet been captured. All 200 sets match cached render states in one core;
194 cached plus six deferred for cleanup in the other. A simple unbounded leak
is not proven: short live resize traces show allocation and freeing.

## Workaround

The local SteamVRLinuxFixes fork adds default-OFF
`STEAMVR_LINUX_FIXES_DESCRIPTOR_POOL_GUARD`. After exact code/segment/match-count
checks, the layer changes five capacity operands in compositor memory before
pool creation: maxSets 200 -> 1600 and all four descriptor budgets x8. It leaves
cache policy and object lifetimes alone. Reaching the larger capacity or another
allocation failure can still reach SteamVR's invalid error continuation.

The 2026-11-29 21:27:04 EET startup trace independently verified two successful
1600-set pools with 1971200 backing bytes each. Headless RADV tests allocated
all 1600 sets using every category budget and freed/reallocated successfully.
Offline signature/mutation/bounds and ASan/UBSan checks pass. Short live resize
captured 100 successes, peak 117/1600; it did not cross 200 live SteamVR sets.
PetPlay reports presentation=ok and the user confirms a usable view.

## Repro and remaining work

No deterministic minimal trigger for reaching 200 cached states is established.
Preserve logs, driver build identity, allocation returns and pool/cache ownership
before restarting. Future work should identify cache-pressure triggers and safe
invalidation/pool growth, and make SteamVR stop or recover after allocation
failure. Indiscriminate pool reset/free can invalidate in-flight or pending work.

See the [full portable investigation and deployment guide](../../steamvr-linux-crash-workarounds.md)
for exact target identity, offsets, guard gates, tests, switches and rollback.
No PetPlay source changes or automatic installation are part of this workaround.

## Source revision

Implementation, tests and the matching detailed report are in local
SteamVRLinuxFixes commit `cb9cba2054de0117308ac10614bbc23d1be00955` on
`local/steamvr-2.18`. This is a local commit reference, not a published upstream
release. PetPlay ships only this documentation; its runtime is unchanged.
