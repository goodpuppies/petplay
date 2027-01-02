import { assertEquals, assertRejects } from "@std/assert";
import { renameWhenFree } from "./install.ts";

Deno.test("an update waits for a file Windows still holds, but not for ever", async () => {
  let tries = 0;
  const heldFor = (times: number) => () => {
    if (++tries <= times) throw new Deno.errors.PermissionDenied("in use");
  };
  await renameWhenFree("a", "b", { rename: heldFor(3), retryMs: 1 });
  assertEquals(tries, 4);
  await assertRejects(
    () => renameWhenFree("a", "b", { rename: heldFor(Infinity), retryMs: 1, timeoutMs: 20 }),
    Deno.errors.PermissionDenied,
  );
});

Deno.test("a missing file is not waited for", async () => {
  await assertRejects(
    () => renameWhenFree("/nonexistent/a", "/nonexistent/b"),
    Deno.errors.NotFound,
  );
});
