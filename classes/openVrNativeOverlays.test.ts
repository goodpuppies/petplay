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

Deno.test("every quad goes behind the open SteamVR dashboard, looking the same, and comes back", () => {
  let width = 0, order = -1, device = false, rows = new Float32Array(12);
  const calls: Record<string, (...args: never[]) => unknown> = {
    CreateOverlay: (_key: never, _name: never, out: Deno.PointerObject) => {
      new BigUint64Array(Deno.UnsafePointerView.getArrayBuffer(out, 8))[0] = 1n;
      return NONE;
    },
    SetOverlayWidthInMeters: (_handle: bigint, meters: number) => (width = meters, NONE),
    SetOverlaySortOrder: (_handle: bigint, value: number) => (order = value, NONE),
    SetOverlayTransformAbsolute: (_handle: bigint, _universe: number, at: Deno.PointerObject) => {
      rows = new Float32Array(Deno.UnsafePointerView.getArrayBuffer(at, 48).slice(0));
      device = false;
      return NONE;
    },
    SetOverlayTransformTrackedDeviceRelative: () => (device = true, NONE),
  };
  const overlay = new Proxy({}, {
    get: (_target, name) => calls[String(name)] ?? (() => NONE),
  }) as OpenVR.IVROverlay;
  const quads = new OpenVrNativeOverlays(null, "test", "test", undefined, overlay);
  const at = (x: number, y: number, z: number) => [...POSE.slice(0, 12), x, y, z, 1];
  // Half a metre in front of the head, on the hand, sorted above everything like a laser.
  const show = () =>
    quads.present({
      key: "wrist",
      pose: at(0, 1.6, -0.5),
      device: { index: 3, relative: POSE },
      widthMeters: 0.2,
      sortOrder: 2,
      texture: { dxgiSharedHandle: 7n, width: 64, height: 64 },
    });

  show();
  assertEquals(device, true, "on the hand");
  assertEquals(order, 2, "its own order");

  quads.yieldToDashboard(at(0, 1.6, 0));
  show();
  assertEquals(device, false, "off the hand");
  assertEquals(order, 0, "no higher than the dashboard");
  assertEquals(rows[11], -4.5, "4 m further away");
  assertEquals(Math.abs(rows[7]! - 1.6) < 1e-5, true, "in the same direction");
  assertEquals(Math.abs(width / 4.5 - 0.2 / 0.5) < 1e-6, true, "the same apparent size");

  quads.yieldToDashboard(at(1, 1.6, 0));
  show();
  assertEquals(rows[3], 0, "it does not follow the head");

  quads.yieldToDashboard(null);
  show();
  assertEquals(device, true, "back on the hand");
  assertEquals(order, 2, "back above");
  assertEquals(width, 0.2, "back to its size");
});
