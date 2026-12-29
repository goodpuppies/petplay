import { assertEquals } from "@std/assert";
import { FriendsCode } from "./friendsCode.ts";

Deno.test("friends' code: only in the instance it was allowed in", () => {
  const code = new FriendsCode();
  assertEquals(code.allowed, false, "off to begin with");
  assertEquals(code.allow(true), false, "not without an instance");
  code.setInstance("a");
  assertEquals(code.allowed, false, "and that does not count for the next one");
  assertEquals(code.allow(true), true);
  code.setInstance("a");
  assertEquals(code.allowed, true);
  code.setInstance("b");
  assertEquals(code.allowed, false, "off in another instance");
  code.setInstance("a");
  assertEquals(code.allowed, false, "and still off when back in the first");
});

Deno.test("friends' code: suspended while the instance is not known", () => {
  const code = new FriendsCode();
  code.setInstance("a");
  code.allow(true);
  code.setInstance(null);
  assertEquals(code.allowed, false);
  code.setInstance("a");
  assertEquals(code.allowed, true, "the VRChat mod restarted");
  code.setInstance(null);
  code.setInstance("b");
  assertEquals(code.allowed, false, "left for another one");
  code.setInstance("a");
  code.allow(true);
  assertEquals(code.allow(false), false, "turned off");
});
