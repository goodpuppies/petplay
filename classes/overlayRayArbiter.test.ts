import { assertAlmostEquals, assertEquals } from "@std/assert";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";
import {
  intersectRayWithQuad,
  OverlayRayArbiter,
  sourceIdForSurface,
} from "./overlayRayArbiter.ts";

/** Column-major 4x4 translation + scale matrix (facing +Z). */
function quadMatrix(x: number, y: number, z: number, w = 1, h = 1): Float32Array {
  return new Float32Array([
    w, 0, 0, 0,
    0, h, 0, 0,
    0, 0, 1, 0,
    x, y, z, 1,
  ]);
}

/** Column-major 4x4 ray pose at (x, y, z) pointing along -Z. */
function rayMatrix(x = 0, y = 0, z = 0): Float32Array {
  return new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    x, y, z, 1,
  ]);
}

function makeMinimalPayload(
  surfaces: NonNullable<WebXRRaythreeRenderPayload["ui"]["surfaces"]>,
): WebXRRaythreeRenderPayload {
  const eye = {
    assets: { geometries: [], materials: [], textures: [] },
    frame: {
      camera: {
        type: "perspective" as const,
        viewMatrix: new Float32Array(16),
        projectionMatrix: new Float32Array(16),
        worldMatrix: new Float32Array(16),
        position: [0, 0, 0] as [number, number, number],
        near: 0.05,
        far: 100,
      },
      lights: [],
      instances: [],
    },
    warnings: [],
  };
  return {
    frame: {
      frameCount: 1,
      eyeWidth: 512,
      eyeHeight: 512,
      outputWidth: 1024,
      outputHeight: 512,
      leftEyeViewMatrix: new Float32Array(16),
      leftEyeProjectionMatrix: new Float32Array(16),
      rightEyeViewMatrix: new Float32Array(16),
      rightEyeProjectionMatrix: new Float32Array(16),
      viewerPosition: new Float32Array(3),
      viewerQuaternion: new Float32Array(4),
      leftEyePosition: new Float32Array(3),
      leftEyeQuaternion: new Float32Array(4),
      rightEyePosition: new Float32Array(3),
      rightEyeQuaternion: new Float32Array(4),
      lookRotation: new Float32Array(16),
      halfFovInRadians: 0.9,
      ipdMeters: 0.064,
    },
    background: [0, 0, 0, 0],
    leftEye: eye,
    rightEye: eye,
    ui: { panels: [], texts: [], images: [], surfaces },
  };
}

Deno.test("intersectRayWithQuad hits front-facing quad and rejects misses / back-side singleSided", () => {
  const out = { distance: Infinity, u: 0, v: 0, px: 0, py: 0, pz: 0, nx: 0, ny: 0, nz: 1 };
  const ray = rayMatrix(0.2, -0.1, 0);
  const quad = quadMatrix(0, 0, -1.5, 1.0, 1.0);

  assertEquals(intersectRayWithQuad(ray, quad, 0.5, 0.5, true, Infinity, out), true);
  assertAlmostEquals(out.distance, 1.5, 1e-6);
  assertAlmostEquals(out.u, 0.2, 1e-6);
  assertAlmostEquals(out.v, -0.1, 1e-6);
  assertAlmostEquals(out.nz, 1, 1e-6);

  // Outside bounds misses.
  assertEquals(intersectRayWithQuad(rayMatrix(0.6, 0, 0), quad, 0.5, 0.5, true, Infinity, out), false);

  // Behind ray (z > 0) misses.
  assertEquals(intersectRayWithQuad(ray, quadMatrix(0, 0, 1.5), 0.5, 0.5, true, Infinity, out), false);

  // Flipped quad (normal -Z, same as ray dir): rejected when singleSided=true, hit when false.
  const backQuad = new Float32Array([
    -1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, -1, 0,
    0, 0, -1.5, 1,
  ]);
  assertEquals(intersectRayWithQuad(ray, backQuad, 0.5, 0.5, true, Infinity, out), false);
  assertEquals(intersectRayWithQuad(ray, backQuad, 0.5, 0.5, false, Infinity, out), true);
  assertAlmostEquals(out.nz, 1, 1e-6); // normal flipped toward ray
});

Deno.test("sourceIdForSurface extracts known prefixes and defaults to webxr", () => {
  const known = new Set(["webxr", "settings", "chrome"]);
  assertEquals(sourceIdForSurface("settings:main", known), "settings");
  assertEquals(sourceIdForSurface("chrome:wrist", known), "chrome");
  assertEquals(sourceIdForSurface("display:1", known), "webxr");
  assertEquals(sourceIdForSurface("panel-a", known), "webxr");
});

Deno.test("OverlayRayArbiter picks nearest surface across sources, honors grab lock, and clears removed sources", () => {
  const arbiter = new OverlayRayArbiter();
  const known = new Set(["webxr", "settings"]);
  const payload = makeMinimalPayload([
    {
      surfaceId: "display-1",
      rootIndex: 0,
      worldMatrix: quadMatrix(0, 0, -1.4, 1.2, 0.8),
      pixelWidth: 800,
      pixelHeight: 500,
      contentRevision: 1,
    },
    {
      surfaceId: "settings:window",
      rootIndex: 1,
      worldMatrix: quadMatrix(0, 0, -0.8, 0.6, 0.6),
      pixelWidth: 600,
      pixelHeight: 600,
      contentRevision: 1,
    },
  ]);

  // Right ray hits center -> closer "settings" at 0.8m wins over "webxr" at 1.4m.
  const c1 = arbiter.update(payload, { "right-ray": rayMatrix(0, 0, 0) }, known);
  assertEquals(c1.length, 1);
  assertEquals(c1[0]!.hand, "right");
  assertEquals(c1[0]!.prevSourceId, null);
  assertEquals(c1[0]!.nextSourceId, "settings");
  assertAlmostEquals(c1[0]!.distance, 0.8, 1e-6);

  // Move ray to x=0.45 (misses settings 0.6m wide, hits webxr 1.2m wide) -> hands off to "webxr".
  const c2 = arbiter.update(payload, { "right-ray": rayMatrix(0.45, 0, 0) }, known);
  assertEquals(c2.length, 1);
  assertEquals(c2[0]!.prevSourceId, "settings");
  assertEquals(c2[0]!.nextSourceId, "webxr");
  assertAlmostEquals(c2[0]!.distance, 1.4, 1e-6);

  // Grab lock on "webxr": moving ray back over closer "settings" stays locked to "webxr".
  arbiter.setGrabLock("right", "webxr");
  const c3 = arbiter.update(payload, { "right-ray": rayMatrix(0, 0, 0) }, known);
  assertEquals(c3.length, 0);
  assertEquals(arbiter.getSnapshot().right.sourceId, "webxr");
  assertAlmostEquals(arbiter.getSnapshot().right.distance, 1.4, 1e-6);

  // Release grab lock -> switches back to closer "settings".
  arbiter.setGrabLock("right", null);
  const c4 = arbiter.update(payload, { "right-ray": rayMatrix(0, 0, 0) }, known);
  assertEquals(c4.length, 1);
  assertEquals(c4[0]!.nextSourceId, "settings");

  // Removing "settings" clears focus cleanly.
  const c5 = arbiter.clearSource("settings");
  assertEquals(c5.length, 1);
  assertEquals(c5[0]!.prevSourceId, "settings");
  assertEquals(c5[0]!.nextSourceId, null);
});

Deno.test("a display showing a picture stops the ray before Settings behind it", () => {
  const arbiter = new OverlayRayArbiter();
  const surface = { rootIndex: 0, pixelWidth: 800, pixelHeight: 500, contentRevision: 1 };
  // Only its backplate is in the UI: wider than a metre, facing away, drawn from behind only.
  const backplate = quadMatrix(0, 0, -1, -1.8, 0.5);
  backplate[10] = -1;
  const payload = makeMinimalPayload([
    { ...surface, surfaceId: "backplate", worldMatrix: backplate, singleSided: true },
    { ...surface, surfaceId: "settings:window", worldMatrix: quadMatrix(0, 0, -1.4, 4, 4) },
  ]);
  const known = new Set(["webxr", "settings"]);
  const focusAt = (x: number, y: number) => {
    arbiter.update(payload, { "right-ray": rayMatrix(x, y, 0) }, known);
    return arbiter.getSnapshot().right.sourceId;
  };
  assertEquals(focusAt(0, 0), "webxr");
  assertEquals(focusAt(0.85, 0.2), "webxr");
  // Settings in view above the display is still reached.
  assertEquals(focusAt(0, 0.4), "settings");
});

Deno.test("a grab lock is cleared only by the source that holds it", () => {
  const arbiter = new OverlayRayArbiter();
  // webxr grabbed a display with the right hand; chromeUi letting go of a squeeze it never acted
  // on must not unlock the hand mid-grab.
  arbiter.setGrabLock("right", "webxr", "webxr");
  arbiter.setGrabLock("right", null, "chrome");
  assertEquals(arbiter.getSnapshot().right.lockedSourceId, "webxr");
  arbiter.setGrabLock("right", null, "webxr");
  assertEquals(arbiter.getSnapshot().right.lockedSourceId, null);
});

Deno.test("a hand's ray does not collide with a wrist-mounted surface on that same hand", () => {
  const arbiter = new OverlayRayArbiter();
  const known = new Set(["webxr", "chrome"]);
  const identity = new Float64Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);
  const payload = makeMinimalPayload([
    {
      surfaceId: "chrome:wrist",
      rootIndex: 0,
      worldMatrix: quadMatrix(0, 0, -0.5, 0.3, 0.3),
      pixelWidth: 528,
      pixelHeight: 528,
      contentRevision: 1,
      renderAnchor: { space: "right-hand", localMatrix: identity },
    },
  ]);

  arbiter.update(
    payload,
    { "right-ray": rayMatrix(0, 0, 0), "left-ray": rayMatrix(0, 0, 0) },
    known,
  );
  const snap = arbiter.getSnapshot();
  assertEquals(snap.right.sourceId, null);
  assertEquals(snap.left.sourceId, "chrome");
});

Deno.test("placeCursors puts a laser on another actor's surface where the surface is now", () => {
  const arbiter = new OverlayRayArbiter();
  const known = new Set(["webxr", "chrome"]);
  const renderAnchor = { space: "left-hand" as const, localMatrix: new Float64Array(16) };
  const wrist = {
    surfaceId: "chrome:wrist",
    rootIndex: 0,
    worldMatrix: quadMatrix(0, 0, -0.5, 0.2, 0.2),
    pixelWidth: 200,
    pixelHeight: 200,
    contentRevision: 1,
    renderAnchor,
  };
  const payload = makeMinimalPayload([wrist]);
  const stale = [0, 0, -0.7, 0, 0, 1];
  const pointer = (cursorSource?: string) => ({
    renderAnchor: { space: "right-ray" },
    renderProps: { overlayRole: "pointer", cursorPlane: stale, cursorSource },
  });
  const onWrist = pointer("chrome"), onOwn = pointer();
  payload.leftEye.frame.instances.push(onWrist as never, onOwn as never);

  const rays = { "right-ray": rayMatrix() };
  arbiter.update(payload, rays, known);
  // The wrist moves 3 cm nearer; webxr has not heard of it.
  wrist.worldMatrix = quadMatrix(0, 0, -0.47, 0.2, 0.2);
  arbiter.update(payload, rays, known);
  arbiter.placeCursors(payload);
  const props = onWrist.renderProps as { cursorPlane: number[]; cursorAnchor?: unknown };
  assertAlmostEquals(props.cursorPlane[2]!, -0.47, 1e-6);
  assertEquals(props.cursorAnchor, renderAnchor);
  assertEquals(onOwn.renderProps.cursorPlane, stale);

  // Off the menu: nothing carries the dot any more.
  arbiter.update(payload, { "right-ray": rayMatrix(1, 0, 0) }, known);
  arbiter.placeCursors(payload);
  assertEquals((onWrist.renderProps as { cursorAnchor?: unknown }).cursorAnchor, undefined);
});

Deno.test("webxr hears how far another actor's surface is behind its own", () => {
  const arbiter = new OverlayRayArbiter();
  const surface = { rootIndex: 0, pixelWidth: 800, pixelHeight: 500, contentRevision: 1 };
  const known = new Set(["webxr", "settings"]);
  const update = (settingsZ: number | null) =>
    arbiter.update(
      makeMinimalPayload([
        ...(settingsZ === null
          ? []
          : [{ ...surface, surfaceId: "settings:window", worldMatrix: quadMatrix(0, 0, settingsZ) }]),
        { ...surface, surfaceId: "display", worldMatrix: quadMatrix(0, 0, -1) },
      ]),
      { "right-ray": rayMatrix() },
      known,
    ).map((change) => [change.nextSourceId, change.otherActorBehind]);
  assertEquals(update(-1.5), [["webxr", 1.5]]);
  assertEquals(update(-1.5), []);
  // Slow movement adds up.
  assertEquals(update(-1.506), []);
  assertEquals(update(-1.512).length, 1);
  assertEquals(update(null), [["webxr", null]]);
  assertEquals(update(null), []);
  // In front it is the one pointed at, and nothing is behind for webxr.
  assertEquals(update(-0.5), [["settings", null]]);
});
