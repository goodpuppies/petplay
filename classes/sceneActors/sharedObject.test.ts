import { assertAlmostEquals, assertEquals } from "@std/assert";
import * as THREE from "three";
import { limitSize, MAX_SIZE_METERS } from "./sharedObject.tsx";

Deno.test("a shared object keeps its shape at the size limit", () => {
  const scale = new THREE.Vector3(100, 100, 100);
  limitSize(scale, [0.1, 0.4, 0.2]);
  assertAlmostEquals(scale.y * 0.4, MAX_SIZE_METERS);
  assertAlmostEquals(scale.x, scale.y);
  const fine = new THREE.Vector3(2, 2, 2);
  limitSize(fine, [0.1, 0.4, 0.2]);
  assertEquals(fine.toArray(), [2, 2, 2]);
});

Deno.test("one that is made larger than the limit keeps its own size", () => {
  const scale = new THREE.Vector3(1, 1, 1);
  limitSize(scale, [6, 1, 6]);
  assertEquals(scale.toArray(), [1, 1, 1]);
});
