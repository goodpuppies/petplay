import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { type Focus, openness, sharpRange, stepFocus } from "./focus.ts";

const focus: Focus = { distance: 2, aperture: 8 };
const hold = (from: Focus, left: number, right: number, seconds: number) => {
  for (let i = 0; i < seconds * 100; i++) from = stepFocus(from, left, right, 0.01);
  return from;
};

Deno.test("the left stick sets the distance and the right one the aperture", () => {
  const further = hold(focus, 1, 0, 1);
  assertAlmostEquals(further.distance, 6, 1e-6);
  assertEquals(further.aperture, 8);
  const wider = hold(focus, 0, 1, 1);
  assertEquals(wider.distance, 2);
  assertAlmostEquals(wider.aperture, 8 / 3, 1e-6);
  assertAlmostEquals(hold(hold(focus, 0.6, -0.6, 0.5), -0.6, 0.6, 0.5).distance, 2, 1e-6);
});

Deno.test("a stick at rest changes nothing, and values stay within what VRChat takes", () => {
  assertEquals(stepFocus(focus, 0.15, -0.15, 1), focus);
  assertEquals(hold(focus, 1, 1, 9), { distance: 10, aperture: 1.4 });
  assertEquals(hold(focus, -1, -1, 9), { distance: 0.3, aperture: 32 });
});

Deno.test("an open aperture and a long lens make less of the photo sharp", () => {
  const depth = (aperture: number, zoom: number) => {
    const { near, far } = sharpRange({ distance: 2, aperture }, zoom);
    assert(near < 2 && far > 2);
    return far - near;
  };
  assert(depth(1.4, 60) < depth(4, 60));
  assert(depth(4, 140) < depth(4, 60));
  assertEquals(sharpRange({ distance: 9, aperture: 32 }, 30).far, Infinity);
});

Deno.test("the iris is open at the smallest number and shut at the largest", () => {
  assertAlmostEquals(openness(1.4), 1);
  assertAlmostEquals(openness(32), 0);
  assert(openness(4) > openness(5.6));
});
