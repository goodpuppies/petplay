import { assertEquals } from "@std/assert";
import { claimSingleInstance, isAllowMultipleEnabled, singleInstancePath } from "./singleInstance.ts";

Deno.test("singleInstancePath uses default filename for 3987 and suffixed filename for custom ports", () => {
  const dir = Deno.makeTempDirSync({ prefix: "petplay-si-" });
  try {
    assertEquals(singleInstancePath(3987, dir).endsWith("petplay-host.json"), true);
    assertEquals(singleInstancePath(4123, dir).endsWith("petplay-host-4123.json"), true);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("isAllowMultipleEnabled detects --allow-multiple", () => {
  assertEquals(isAllowMultipleEnabled(["--allow-multiple"]), true);
  assertEquals(isAllowMultipleEnabled(["dev"]), false);
});

Deno.test("claimSingleInstance writes and releases PID file for current process", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "petplay-si-" });
  try {
    const port = 49123;
    const path = singleInstancePath(port, dir);
    const { killedPids, release } = await claimSingleInstance({ port, dir });
    assertEquals(killedPids, []);
    const stored = JSON.parse(Deno.readTextFileSync(path));
    assertEquals(stored.pid, Deno.pid);
    assertEquals(stored.port, port);
    release();
    let exists = true;
    try {
      Deno.statSync(path);
    } catch {
      exists = false;
    }
    assertEquals(exists, false);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
