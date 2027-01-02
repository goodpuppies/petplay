import { assertEquals } from "@std/assert";
import { createHash } from "node:crypto";
import { BASE_TESTS_VERSION } from "../classes/branchBuild.ts";

/** Of the files that say what a build must do, at `BASE_TESTS_VERSION`. */
const FILES = ["../tests/playtest/base.ts", "./base-tests.ts"];
const AT: { version: number; sha256: string } = {
  version: 1,
  sha256: "d7ed796edbea8a6e1d85ff13d8a282432a4ee857593c3e164659e6d6f5336f40",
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
