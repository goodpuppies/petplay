import { assert, assertEquals } from "@std/assert";
import { clearanceOf, nextDismissArmed, sizeLimitFactor } from "./grabbox.tsx";

Deno.test("a box is at most 8 m, unless it was larger when it was grabbed", () => {
  assertEquals(sizeLimitFactor(2, 1), 1);
  assertEquals(sizeLimitFactor(16, 1), 0.5);
  assertEquals(sizeLimitFactor(12, 12), 1);
  assertEquals(sizeLimitFactor(24, 12), 0.5);
  assertEquals(sizeLimitFactor(0, 0), 1);
});

Deno.test("shrinking arms below 10 cm and disarms above 13", () => {
  assertEquals([0.11, 0.09].map((size) => nextDismissArmed(false, size)), [false, true]);
  assertEquals([0.12, 0.14].map((size) => nextDismissArmed(true, size)), [true, false]);
});

Deno.test("the delete mark clears the corners of what it marks", () => {
  // Turned so that a corner points at the viewer, which is as near as a box gets.
  assert(clearanceOf([0.1, 0.06, 0.005]) > Math.hypot(0.05, 0.03, 0.0025));
  assert(clearanceOf([0.09, 0.09, 0.09]) > 0.045 * Math.sqrt(3));
});
