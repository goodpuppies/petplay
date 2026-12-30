import { assertEquals } from "@std/assert";
import { createHash } from "node:crypto";
import { BASE_TESTS_VERSION } from "../classes/branchBuild.ts";

/** Of the files that say what a build must do, at `BASE_TESTS_VERSION`. */
const FILES = ["../tests/playtest/base.ts", "./base-tests.ts"];
const AT: { version: number; sha256: string } = {
  version: 1,
  sha256: "b7f6e7986af928822ccba2c70240a2ba61300e16a9cf8e94b4c529274a907a68",
};

Deno.test("the base tests did not change without their version", () => {
  const hash = createHash("sha256");
  for (const file of FILES) {
    hash.update(Deno.readTextFileSync(new URL(file, import.meta.url)).replaceAll("\r\n", "\n"));
  }
  assertEquals(
    { version: BASE_TESTS_VERSION, sha256: hash.digest("hex") },
    AT,
    "The base tests changed. If they check more, or it should not count as passed before, raise " +
      "BASE_TESTS_VERSION (classes/branchBuild.ts): older builds are then hidden until rebuilt. " +
      "They must not check less. Then put the new values here.",
  );
});
