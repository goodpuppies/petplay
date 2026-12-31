import { assertEquals } from "@std/assert";
import { sanitizeConfig } from "./config.ts";

Deno.test("every toggle is off unless the setting says otherwise", () => {
  for (
    const key of [
      "copyAutomatically",
      "saveAutomatically",
      "severalPictures",
      "snapToLevel",
    ] as const
  ) {
    for (const raw of [null, "x", {}, { [key]: 1 }]) {
      assertEquals(sanitizeConfig(raw)[key], false);
    }
    assertEquals(sanitizeConfig({ [key]: true })[key], true);
  }
});

Deno.test("the grab threshold stays within what the slider has", () => {
  const of = (grabThreshold: unknown) => sanitizeConfig({ grabThreshold }).grabThreshold;
  assertEquals([0.2, 0, 3, "0.2", NaN].map(of), [0.2, 0.05, 0.95, 0.35, 0.35]);
});

Deno.test("pictures are as wide as the frame, or tighter", () => {
  const of = (zoom: unknown) => sanitizeConfig({ zoom }).zoom;
  assertEquals([1.2, 0.5, 9, null].map(of), [1.2, 1, 2, 1]);
});

Deno.test("photos are focused at the dot, or behind it", () => {
  const of = (focusOffset: unknown) => sanitizeConfig({ focusOffset }).focusOffset;
  assertEquals([0.1, -0.1, 3, "1"].map(of), [0.1, 0, 0.5, 0]);
});
