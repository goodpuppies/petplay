import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import {
  type Focus,
  focusBehind,
  focusText,
  lengthText,
  openness,
  sameFocus,
  sharpRange,
  stepFocus,
} from "./focus.ts";

const focus: Focus = { distance: 2, aperture: 8 };
const hold = (from: Focus, push: number, deepen: number, seconds: number) => {
  for (let i = 0; i < seconds * 100; i++) from = stepFocus(from, push, deepen, 0.01);
  return from;
};

Deno.test("one stick sets the distance and the other the aperture", () => {
  const further = hold(focus, 1, 0, 1);
  assertAlmostEquals(further.distance, 6, 1e-6);
  assertEquals(further.aperture, 8);
  const wider = hold(focus, 0, -1, 1);
  assertEquals(wider.distance, 2);
  assertAlmostEquals(wider.aperture, 8 / 3, 1e-6);
  assertAlmostEquals(hold(hold(focus, 0.6, -0.6, 0.5), -0.6, 0.6, 0.5).distance, 2, 1e-6);
});

Deno.test("a stick at rest changes nothing, and values stay within what VRChat takes", () => {
  assertEquals(stepFocus(focus, 0.15, -0.15, 1), focus);
  assertEquals(hold(focus, 1, -1, 9), { distance: 10, aperture: 1.4 });
  assertEquals(hold(focus, -1, 1, 9), { distance: 0.3, aperture: 32 });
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

Deno.test("lengths are in centimetres up to a metre", () => {
  assertEquals([0.04, 0.994, 0.996, 2.04, 29.9, 30, Infinity].map(lengthText), [
    "4 cm",
    "99 cm",
    "1.0 m",
    "2.0 m",
    "29.9 m",
    "30+ m",
    "30+ m",
  ]);
  assertEquals(focusText({ distance: 9, aperture: 32 }, { distance: 9.1, aperture: 32 }, 30), [
    "Focus 9.0 m",
    "Depth of field 30+ m",
  ]);
});

Deno.test("a photo is focused behind the dot, within what VRChat takes", () => {
  assertEquals(focusBehind(focus, 0), focus);
  assertAlmostEquals(focusBehind(focus, 0.1).distance, 2.1, 1e-9);
  assertEquals(focusBehind({ distance: 9.9, aperture: 8 }, 0.5), { distance: 10, aperture: 8 });
  const sent = focusBehind(focus, 0.1);
  assert(sameFocus({ ...sent, distance: Math.fround(sent.distance) }, sent));
  assert(!sameFocus(focus, sent));
});
