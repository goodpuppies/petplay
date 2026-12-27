import { assert, assertAlmostEquals } from "@std/assert";
import * as THREE from "three";
import {
  desktopCursorPoints,
  movePointerToRay,
  type PointerRay,
  pointerRayOf,
  PointerRaySmoother,
  ScenePointerSmoother,
} from "./pointerRaySmoothing.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";

const FRAME_MS = 1000 / 72;
const beamBounds = { min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] } as const;
const dotBounds = { min: [-1, -1, 0], max: [1, 1, 0] } as const;
/** A wall 2 m ahead. */
const wall = [0, 0, -2, 0, 0, 1] as const;

function hand(yaw: number): THREE.Matrix4 {
  return new THREE.Matrix4().makeRotationY(yaw).setPosition(0.1, 0, 0);
}
function reach(yaw: number): number {
  return 2 / Math.cos(yaw);
}
/** The meshes as `petplayXrController.tsx` places them, for a hand turned by `yaw`. */
function beam(yaw: number): THREE.Matrix4 {
  const length = reach(yaw);
  return hand(yaw).multiply(new THREE.Matrix4().makeTranslation(0, 0, -length / 2))
    .scale(new THREE.Vector3(0.005, 0.005, length));
}
function dot(yaw: number): THREE.Matrix4 {
  return hand(yaw).multiply(new THREE.Matrix4().makeTranslation(0, 0, -reach(yaw)))
    .scale(new THREE.Vector3(0.01, 0.01, 0.01));
}
function rayAt(yaw: number): PointerRay {
  return pointerRayOf(beamBounds, beam(yaw).elements, undefined)!;
}
function near(actual: ArrayLike<number>, expected: ArrayLike<number>, tolerance = 1e-6) {
  for (let i = 0; i < 16; i++) assertAlmostEquals(actual[i]!, expected[i]!, tolerance, `element ${i}`);
}

Deno.test("beam and dot give the same ray", () => {
  const a = rayAt(0.3);
  const b = pointerRayOf(dotBounds, dot(0.3).elements, reach(0.3))!;
  assertAlmostEquals(a.origin.distanceTo(b.origin), 0, 1e-9);
  assertAlmostEquals(a.dir.distanceTo(b.dir), 0, 1e-9);
});

Deno.test("a pointer moved to another ray sits where that ray would have placed it", () => {
  for (const [isBeam, mesh] of [[true, beam], [false, dot]] as const) {
    const matrix = mesh(0.3).toArray();
    movePointerToRay(matrix, isBeam, rayAt(0.3), rayAt(0.25), wall);
    near(matrix, mesh(0.25).elements);
  }
});

Deno.test("both modes damp tremor, and amount 0 is raw", () => {
  const spread = (amount: number, mode: "ema" | "one-euro") => {
    const smoother = new PointerRaySmoother();
    let sum = 0;
    for (let i = 0; i < 200; i++) {
      const ray = smoother.step("right-ray", rayAt(i % 2 ? 0.0004 : -0.0004), amount, mode, i * FRAME_MS, i);
      if (i > 100) sum += Math.abs(ray.dir.x);
    }
    return sum;
  };
  const raw = spread(0, "ema");
  assert(spread(0.45, "ema") < raw * 0.5);
  assert(spread(0.8, "one-euro") < raw * 0.6);
});

Deno.test("both eyes and both meshes share one step per frame", () => {
  const eye = (yaw: number) => ({
    assets: { geometries: [{ id: 1, bounds: beamBounds }, { id: 2, bounds: dotBounds }] },
    frame: {
      instances: [[1, beam(yaw)], [2, dot(yaw)]].map(([geometryId, matrix]) => ({
        geometryId,
        worldMatrix: Float64Array.from((matrix as THREE.Matrix4).elements),
        renderAnchor: { space: "right-ray" },
        renderProps: {
          overlayRole: "pointer",
          cursorPlane: wall,
          cursorDistance: reach(yaw),
          cursorSmoothing: 0.45,
          cursorSmoothingMode: "ema",
        },
      })),
    },
  });
  const smoother = new ScenePointerSmoother();
  const frame = (yaw: number, i: number) => {
    const payload = { leftEye: eye(yaw), rightEye: eye(yaw) };
    smoother.apply(payload as unknown as WebXRRaythreeRenderPayload, i * FRAME_MS, i);
    return payload;
  };
  frame(0, 0);
  const { leftEye, rightEye } = frame(0.1, 1);
  const [beamMatrix, dotMatrix] = leftEye.frame.instances.map((i) => i.worldMatrix);
  near(beamMatrix!, rightEye.frame.instances[0]!.worldMatrix);
  near(dotMatrix!, rightEye.frame.instances[1]!.worldMatrix);
  // The dot is just off the wall, between the old and new aim, at the beam's end.
  assertAlmostEquals(dotMatrix![14]!, -1.998, 1e-6);
  assert(dotMatrix![12]! < 0.1 && dotMatrix![12]! > dot(0.1).elements[12]!);
  assertAlmostEquals(beamMatrix![12]! - beamMatrix![8]! / 2, dotMatrix![12]!, 0.005);
  // It ends 2 cm early at 2 m, so that the dot stays clear.
  assertAlmostEquals(beamMatrix![14]! - beamMatrix![10]! / 2, -1.98, 1e-3);
  // Flat on it, whatever way the laser comes in.
  assertAlmostEquals(Math.abs(dotMatrix![8]!), 0, 1e-9);
  assertAlmostEquals(Math.abs(dotMatrix![9]!), 0, 1e-9);
  const [instance] = leftEye.frame.instances.slice(1);
  const onDesktop = { ...instance!, renderProps: { ...instance!.renderProps, cursorOnDesktop: true } };
  const points = desktopCursorPoints([instance!, onDesktop]);
  assert(points.length === 1);
  [dotMatrix![12]!, dotMatrix![13]!, -2].forEach((v, i) => assertAlmostEquals(points[0]![i]!, v, 1e-9));
});

Deno.test("a beam placed for an old hit reaches the surface where it is now", () => {
  for (const cursorSmoothing of [0, 0.45]) {
    const instance = {
      geometryId: 1,
      worldMatrix: Float64Array.from(beam(0).elements),
      renderAnchor: { space: "right-ray" },
      renderProps: {
        overlayRole: "pointer",
        // The beam was made 2 m long; the surface is now at 1 m.
        cursorPlane: [0, 0, -1, 0, 0, 1],
        cursorSmoothing,
      },
    };
    const eye = {
      assets: { geometries: [{ id: 1, bounds: beamBounds }] },
      frame: { instances: [instance] },
    };
    new ScenePointerSmoother().apply(
      { leftEye: eye, rightEye: eye } as unknown as WebXRRaythreeRenderPayload,
      0,
      0,
    );
    const m = instance.worldMatrix;
    assertAlmostEquals(m[14]! - m[10]! / 2, -0.99, 1e-6);
    assertAlmostEquals(m[14]! + m[10]! / 2, 0, 1e-6);
  }
});
