import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import { OpenVrNativeOverlays } from "./openVrNativeOverlays.ts";

function assertEquals(actual: unknown, expected: unknown, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${expected}, got ${actual}`);
}

const NONE = OpenVR.OverlayError.VROverlayError_None;
const FAILED = OpenVR.OverlayError.VROverlayError_RequestFailed;
const POSE = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const KEEP_NONE: ReadonlySet<string> = new Set();

/** SteamVR as far as visibility goes; `refuseHides` hides fail, `ignoreHides` lie about it. */
function fakeSteamVr() {
  const visible = new Set<bigint>();
  const textured = new Set<bigint>();
  const fake = { visible, textured, refuseHides: 0, ignoreHides: false };
  let created = 0n;
  const calls: Record<string, (...args: never[]) => unknown> = {
    CreateOverlay: (_key: never, _name: never, out: Deno.PointerObject) => {
      const bytes = Deno.UnsafePointerView.getArrayBuffer(out, 8);
      new BigUint64Array(bytes)[0] = ++created;
      return NONE;
    },
    ShowOverlay: (handle: bigint) => (visible.add(handle), NONE),
    HideOverlay: (handle: bigint) => {
      if (fake.refuseHides > 0) {
        fake.refuseHides--;
        return FAILED;
      }
      if (!fake.ignoreHides) visible.delete(handle);
      return NONE;
    },
    IsOverlayVisible: (handle: bigint) => visible.has(handle),
    SetOverlayTexture: (handle: bigint) => (textured.add(handle), NONE),
    ClearOverlayTexture: (handle: bigint) => (textured.delete(handle), NONE),
    DestroyOverlay: (handle: bigint) => {
      visible.delete(handle);
      textured.delete(handle);
      return NONE;
    },
  };
  const overlay = new Proxy({}, {
    get: (_target, name) => calls[String(name)] ?? (() => NONE),
  }) as OpenVR.IVROverlay;
  return { fake, quads: new OpenVrNativeOverlays(null, "test", "test", undefined, overlay) };
}

function showDesktop(quads: OpenVrNativeOverlays, key: string): void {
  quads.present({
    key,
    pose: POSE,
    widthMeters: 1,
    texture: { dxgiSharedHandle: 7n, width: 3840, height: 1080 },
  });
}

Deno.test("a deleted display SteamVR refused to hide is asked again until it is gone", () => {
  const { fake, quads } = fakeSteamVr();
  showDesktop(quads, "display-1");
  assertEquals(fake.visible.size, 1, "shown");
  fake.refuseHides = 2;
  quads.retain(KEEP_NONE);
  assertEquals(fake.visible.size, 1, "still visible after the refusal");
  quads.retain(KEEP_NONE);
  quads.retain(KEEP_NONE);
  assertEquals(fake.visible.size, 0, "hidden by a later frame");
  assertEquals(quads.hideFailures, 2, "both refusals counted");
});

Deno.test("a quad that stays visible is destroyed, never kept as a spare", () => {
  for (const mode of ["refuse", "ignore"] as const) {
    const { fake, quads } = fakeSteamVr();
    quads.unusedFramesBeforeParking = 3;
    showDesktop(quads, "display-1");
    if (mode === "refuse") fake.refuseHides = 1000;
    else fake.ignoreHides = true;
    for (let frame = 0; frame < 5; frame++) quads.retain(KEEP_NONE);
    assertEquals(fake.visible.size, 0, `${mode}: gone from the room`);
    assertEquals(quads.spare, 0, `${mode}: not a spare`);
  }
});

Deno.test("a spare desktop quad holds no picture and is reused with the new one", () => {
  const { fake, quads } = fakeSteamVr();
  quads.unusedFramesBeforeParking = 1;
  showDesktop(quads, "display-1");
  for (let frame = 0; frame < 3; frame++) quads.retain(KEEP_NONE);
  assertEquals(quads.spare, 1, "kept as a spare");
  assertEquals(fake.textured.size, 0, "without the old picture");
  showDesktop(quads, "display-2");
  assertEquals(quads.spare, 0, "reused");
  assertEquals(fake.visible.size, 1, "one display in the room");
  assertEquals(fake.textured.size, 1, "with a picture");
});
