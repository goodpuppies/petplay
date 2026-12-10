import * as THREE from "three";
import { assert, assertAlmostEquals } from "@std/assert";
import { distanceAlongView, fillPlacement, fillPose, isAtPose, moveToward } from "./fillView.ts";

// The 2D lab's eye: 90° wide, 16:9.
const lens = { left: 1, right: 1, up: 9 / 16, down: 9 / 16 };

Deno.test("a 16:9 window fills a 16:9 view at its half width", () => {
  const { distance, up } = fillPlacement(lens, 1.6, 0.9);
  assertAlmostEquals(distance, 0.8);
  assertAlmostEquals(up, 0);
});

Deno.test("the narrower axis decides, and the front face sits at the fit", () => {
  // A square window in a wide view fits by height.
  assertAlmostEquals(fillPlacement(lens, 1, 1).distance, 1 / (9 / 8));
  assertAlmostEquals(fillPlacement(lens, 1.6, 0.9, 0.1).distance, 0.85);
});

Deno.test("an asymmetric lens raises or lowers the centre", () => {
  const { distance, up } = fillPlacement({ left: 1, right: 1, up: 1, down: 0.5 }, 1, 1.5);
  assertAlmostEquals(distance, 1);
  assertAlmostEquals(up, 0.25);
});

Deno.test("moveToward lands the window square in front of a turned head, inside its parent", () => {
  const head = new THREE.Vector3(1, 1.5, 2);
  const headQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.3, 0.8, 0, "YXZ"));
  const parent = new THREE.Group();
  parent.position.set(0.5, 0, -1);
  parent.rotation.y = 0.4;
  const target = new THREE.Group();
  target.position.set(0, 1, -3);
  target.rotation.set(0.2, -0.5, 0.1);
  const box = new THREE.Group();
  box.position.set(0.1, 0, 0);
  box.scale.setScalar(2);
  parent.add(target);
  target.add(box);
  parent.updateMatrixWorld(true);

  const position = new THREE.Vector3(), quaternion = new THREE.Quaternion();
  fillPose(head, headQuat, fillPlacement(lens, 1.6, 0.9), position, quaternion);
  assertAlmostEquals(distanceAlongView(head, headQuat, position), 0.8);

  moveToward(target, box, position, quaternion, 0.5);
  assert(!isAtPose(box, position, quaternion));
  moveToward(target, box, position, quaternion, 1);
  assert(isAtPose(box, position, quaternion));
  const scale = box.getWorldScale(new THREE.Vector3());
  assertAlmostEquals(scale.x, 2, 1e-6);
});
