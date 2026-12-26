import { assert, assertEquals } from "@std/assert";
import type { HudMessage } from "./hudMessageTypes.ts";
import { installNotices } from "./updateNotices.ts";
import { takeRestartMark, writeRestartMark } from "./restart.ts";

Deno.test("install notices: one bar that only grows, with few updates and the same look", () => {
  const sent: HudMessage[] = [];
  const { step, done } = installNotices("Installing 1.2.3", (message) => sent.push(message));
  step({ phase: "preparing", receivedBytes: 0, totalBytes: null });
  for (let i = 0; i <= 10_000; i++) {
    step({ phase: "downloading", receivedBytes: i, totalBytes: 10_000 });
  }
  step({ phase: "verifying", receivedBytes: 0, totalBytes: null });
  step({ phase: "installing", receivedBytes: 0, totalBytes: null });
  assert(sent.length < 100, `${sent.length} updates`);
  assertEquals(new Set(sent.map(({ id, icon, text }) => `${id} ${icon} ${text}`)).size, 1);
  const bar = sent.map((message) => message.progress!);
  assertEquals(bar, [...bar].sort((a, b) => a - b));
  assert(bar.at(-1)! < 1, "it is done when the installer says so");
  done();
  assertEquals(sent.at(-1)!.progress, 1);
});

Deno.test("restart mark: read once, and not when it is old", () => {
  const dir = Deno.makeTempDirSync({ prefix: "petplay-restart-" });
  try {
    assertEquals(takeRestartMark(dir), null);
    writeRestartMark(dir, 1000);
    assertEquals(typeof takeRestartMark(dir, 2000)?.version, "string");
    assertEquals(takeRestartMark(dir, 2000), null);
    writeRestartMark(dir, 1000);
    assertEquals(takeRestartMark(dir, 1000 + 10 * 60_000), null);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
