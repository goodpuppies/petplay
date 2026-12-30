import { assertEquals } from "@std/assert";
import { barOffset, clampOffset } from "./scrollModel.ts";

Deno.test("scrolling stops at both ends, and the bar reaches them", () => {
  assertEquals([-1, 3, 99].map((at) => clampOffset(at, 20, 11)), [0, 3, 9]);
  assertEquals(clampOffset(4, 5, 11), 0);
  // A bar of 100 with a thumb of 20: its middle goes from 10 to 90.
  assertEquals([0, 10, 50, 90, 100].map((y) => barOffset(y, 100, 20, 21, 11)), [0, 0, 5, 10, 10]);
  assertEquals(barOffset(5, 20, 20, 21, 11), 0);
});
