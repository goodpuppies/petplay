import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import * as THREE from "three";
import { faceViewer, ShakeDetector } from "./shakeToFace.ts";

/** Feeds x positions at 90 Hz; returns the sample indices where a shake fired. */
function feed(detector: ShakeDetector, xs: number[], startMs = 0): number[] {
  const fired: number[] = [];
  xs.forEach((x, i) => {
    if (detector.push(new THREE.Vector3(x, 1.5, -1), startMs + i * (1000 / 90))) fired.push(i);
  });
  return fired;
}

/** A sine sweep of `amplitude` metres, `hz` cycles a second, for `seconds`. */
function sweep(amplitude: number, hz: number, seconds: number): number[] {
  const count = Math.round(seconds * 90);
  return Array.from({ length: count }, (_, i) => amplitude * Math.sin(2 * Math.PI * hz * i / 90));
}

Deno.test("a quick side-to-side shake fires once", () => {
  const fired = feed(new ShakeDetector(), sweep(0.08, 3, 1.5));
  assertEquals(fired.length, 1);
});

Deno.test("a slow back-and-forth drag does not fire", () => {
  assertEquals(feed(new ShakeDetector(), sweep(0.3, 0.5, 4)), []);
});

Deno.test("small tremor does not fire", () => {
  assertEquals(feed(new ShakeDetector(), sweep(0.015, 6, 2)), []);
});

Deno.test("a straight drag does not fire", () => {
  const xs = Array.from({ length: 180 }, (_, i) => i * 0.01);
  assertEquals(feed(new ShakeDetector(), xs), []);
});

Deno.test("cooldown keeps a long shake to one trigger until it passes", () => {
  const fired = feed(new ShakeDetector(), sweep(0.08, 3, 4));
  assert(fired.length >= 1 && fired.length <= 3, `fired ${fired.length} times`);
  for (let i = 1; i < fired.length; i++) {
    assert((fired[i] - fired[i - 1]) / 90 >= 1.2, "fired inside the cooldown");
  }
});

Deno.test("faceViewer turns the window upright toward the head about its centre", () => {
  const parent = new THREE.Group();
  parent.position.set(0.5, 0, 0);
  parent.rotation.y = 0.3;
  const target = new THREE.Group();
  target.position.set(0, 1.2, -2);
  target.rotation.set(0.4, -1.1, 0.25);
  const face = new THREE.Group();
  face.position.set(0.1, 0, 0); // the window sits off the grab target's origin
  parent.add(target);
  target.add(face);
  parent.updateMatrixWorld(true);
  const centreBefore = face.getWorldPosition(new THREE.Vector3());

  const head = new THREE.Vector3(0, 1.6, 0);
  assert(faceViewer(target, face, head));
  parent.updateMatrixWorld(true);

  const centreAfter = face.getWorldPosition(new THREE.Vector3());
  assertAlmostEquals(centreAfter.distanceTo(centreBefore), 0, 1e-6);
  const quat = face.getWorldQuaternion(new THREE.Quaternion());
  const front = new THREE.Vector3(0, 0, 1).applyQuaternion(quat);
  const toHead = head.clone().sub(centreAfter).normalize();
  assertAlmostEquals(front.dot(toHead), 1, 1e-6);
  const right = new THREE.Vector3(1, 0, 0).applyQuaternion(quat);
  assertAlmostEquals(right.y, 0, 1e-6); // no roll
});
