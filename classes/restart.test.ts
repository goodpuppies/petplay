import { assertEquals } from "@std/assert";
import { claimCrashRestart, takeRestartMark, writeRestartMark } from "./restart.ts";

Deno.test("PetPlay starts again after a crash, but not when it crashes again right away", () => {
  const dir = Deno.makeTempDirSync({ prefix: "petplay-restart-" });
  try {
    const now = Date.now();
    assertEquals(claimCrashRestart(dir, now), true);
    assertEquals(claimCrashRestart(dir, now + 60_000), false);
    assertEquals(claimCrashRestart(dir, now + 11 * 60_000), true);

    writeRestartMark(dir, now, true);
    assertEquals(takeRestartMark(dir, now + 5_000)?.crashed, true);
    assertEquals(takeRestartMark(dir, now + 5_000), null);
    writeRestartMark(dir, now);
    assertEquals(takeRestartMark(dir, now + 5_000)?.crashed, false);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
