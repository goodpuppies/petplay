import { assertEquals } from "@std/assert";
import { nextDismissArmed, sizeLimitFactor } from "./grabbox.tsx";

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
