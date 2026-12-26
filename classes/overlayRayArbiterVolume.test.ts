import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import * as THREE from "three";
import { intersectRayWithBox, OverlayRayArbiter } from "./overlayRayArbiter.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";

const hit = () => ({ distance: Infinity, u: 0, v: 0, px: 0, py: 0, pz: 0, nx: 0, ny: 0, nz: 0 });
const min = [-1, -1, -1], max = [1, 1, 1];
const rayAt = (x: number, y: number, z: number) =>
  new THREE.Matrix4().makeTranslation(x, y, z).elements;

Deno.test("a ray hits a moved, turned and scaled box on the face it reaches first", () => {
  const box = new THREE.Matrix4().compose(
    new THREE.Vector3(0, 1, -3),
    new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2),
    new THREE.Vector3(0.5, 0.5, 0.5),
  ).elements;
  const out = hit();
  assert(intersectRayWithBox(rayAt(0.2, 1, 0), box, min, max, Infinity, out));
  assertAlmostEquals(out.distance, 2.5, 1e-6);
  assertAlmostEquals(out.px, 0.2, 1e-6);
  assertAlmostEquals(out.nz, 1, 1e-6);
  assert(!intersectRayWithBox(rayAt(0.6, 1, 0), box, min, max, Infinity, hit()), "past its side");
  assert(!intersectRayWithBox(rayAt(0, 1, 0), box, min, max, 2, hit()), "behind something nearer");
  assert(!intersectRayWithBox(rayAt(0, 1, -5), box, min, max, Infinity, hit()), "behind the ray");
});

Deno.test("a hand inside the box points at it", () => {
  const out = hit();
  const box = new THREE.Matrix4().elements;
  assert(intersectRayWithBox(rayAt(0, 0, 0.5), box, min, max, Infinity, out));
  assertEquals(out.distance, 0);
  assertAlmostEquals(out.nz, 1);
});

Deno.test("a mesh is still found once its geometry is no longer sent", () => {
  const arbiter = new OverlayRayArbiter();
  const scene = (geometries: unknown[]) =>
    ({
      ui: { surfaces: [] },
      leftEye: {
        assets: { geometries },
        frame: {
          instances: [{
            geometryId: 7,
            worldMatrix: rayAt(0, 0, -3),
            renderProps: { rayVolume: "toy" },
          }],
        },
      },
    }) as unknown as WebXRRaythreeRenderPayload;
  const known = new Set(["webxr", "toy"]);
  const rays = { "right-ray": rayAt(0, 0, 0) };
  arbiter.update(scene([{ id: 7, bounds: { min, max } }]), rays, known);
  assertEquals(arbiter.getSnapshot().right.sourceId, "toy");
  arbiter.update(scene([]), rays, known);
  assertEquals(arbiter.getSnapshot().right.sourceId, "toy");
  arbiter.clearSource("toy");
  arbiter.update(scene([]), rays, known);
  assertEquals(arbiter.getSnapshot().right.sourceId, null);
});
