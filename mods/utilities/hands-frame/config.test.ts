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
