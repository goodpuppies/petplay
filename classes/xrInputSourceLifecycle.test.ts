import { assertEquals } from "@std/assert";
import { createSyncXRInputSourceStates } from "../submodules/threewebxrwebgpudeno/submodules/xr/packages/xr/src/input.ts";
import { XRControllerLayoutLoader, type XRControllerLayout } from "../submodules/threewebxrwebgpudeno/submodules/xr/packages/xr/src/controller/layout.ts";

Deno.test("removing a controller while its layout loads prevents a stale controller HUD", async () => {
  const original = XRControllerLayoutLoader.prototype.load;
  let resolve!: (layout: XRControllerLayout) => void;
  XRControllerLayoutLoader.prototype.load = () => new Promise<XRControllerLayout>((r) => { resolve = r; });
  const session = new EventTarget() as XRSession;
  const inputSource = { handedness: "right", profiles: ["test"], targetRayMode: "tracked-pointer" } as XRInputSource;
  const added: unknown[] = [];
  const sync = createSyncXRInputSourceStates((state) => added.push(state), undefined);
  try {
    const initial = sync(session, [], [{ isPrimary: true, added: [inputSource] }]);
    assertEquals(initial.length, 0); // Pending async layout has no mounted state yet.
    const removed = sync(session, initial, [{ isPrimary: true, removed: [inputSource] }]);
    assertEquals(removed.length, 0);
    resolve({ components: {} } as XRControllerLayout);
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(added.length, 0);
  } finally { XRControllerLayoutLoader.prototype.load = original; }
});
