import { assertEquals } from "@std/assert";
import { sanitizeConfig } from "./config.ts";

Deno.test("pictures are copied only when asked, unless the setting says otherwise", () => {
  for (const raw of [null, "x", {}, { copyAutomatically: 1 }]) {
    assertEquals(sanitizeConfig(raw).copyAutomatically, false);
  }
  assertEquals(sanitizeConfig({ copyAutomatically: true }).copyAutomatically, true);
});
