import { assertEquals } from "@std/assert";
import { sanitizeConfig } from "./config.ts";

Deno.test("pictures are copied only when asked, unless the setting says otherwise", () => {
  for (const raw of [null, "x", {}, { copyAutomatically: 1 }]) {
    assertEquals(sanitizeConfig(raw).copyAutomatically, false);
  }
  assertEquals(sanitizeConfig({ copyAutomatically: true }).copyAutomatically, true);
});

Deno.test("the grab threshold stays within what the slider has", () => {
  const of = (grabThreshold: unknown) => sanitizeConfig({ grabThreshold }).grabThreshold;
  assertEquals([0.2, 0, 3, "0.2", NaN].map(of), [0.2, 0.05, 0.95, 0.35, 0.35]);
});
