import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import * as THREE from "three";
import { beginShot, between, endShot, lookAt, pendingShot, type Rectangle } from "./flash.ts";

const rectangle = (x: number, width: number): Rectangle => ({
  position: new THREE.Vector3(x, 0, 0),
  quaternion: new THREE.Quaternion(),
  width,
  height: 1,
});

Deno.test("a white flash at once, then the frame goes to where the picture will be", () => {
  const start = lookAt(0);
  assertEquals([start.flash, start.sheet, start.moved], [1, 0, 0]);
  const end = lookAt(400);
  assertEquals([end.flash, end.sheet, end.moved], [0, 1, 1]);
  assert(lookAt(400 + 450).lines > 0.5, "the lines show that it is still working");
  const half = between(rectangle(0, 1), rectangle(2, 3), 0.5, rectangle(0, 0));
  assertAlmostEquals(half.position.x, 1);
  assertAlmostEquals(half.width, 2);
});

Deno.test("an earlier shot that ends late leaves the next one alone", () => {
  const first = { at: 0, taken: 10, from: rectangle(0, 1), to: rectangle(0, 1) };
  const second = { ...first, taken: 11 };
  beginShot(first);
  beginShot(second);
  endShot(10);
  assertEquals(pendingShot(100), second);
  endShot(11);
  assertEquals(pendingShot(100), null);
  beginShot(first);
  assertEquals(pendingShot(60_000), null, "nothing waits for ever");
});
