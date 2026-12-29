import { assertEquals } from "@std/assert";
import { agentReplPath } from "./utils.ts";

Deno.test("without a secret the agent REPL's paths are as asked for", () => {
  assertEquals(agentReplPath("/message", null), "/message");
});

Deno.test("with a secret only paths under it are answered", () => {
  assertEquals(agentReplPath("/abc/message", "abc"), "/message");
  assertEquals(agentReplPath("/message", "abc"), null);
  assertEquals(agentReplPath("/abcd/message", "abc"), null);
  assertEquals(agentReplPath("/abc", "abc"), null);
});
