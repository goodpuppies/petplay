import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { archiveCurrentLog, createFrameCpuGuard, isSteamFrameHost } from "./runLog.ts";

Deno.test("each run logs to current.log; the previous one is kept under its start time", () => {
  const directory = Deno.makeTempDirSync();
  try {
    assertEquals(archiveCurrentLog(directory), join(directory, "current.log"), "first run");
    Deno.writeTextFileSync(
      join(directory, "current.log"),
      "[petplay log] x\nstarted 2026-11-12T18:05:05.170Z\n",
    );
    assertEquals(archiveCurrentLog(directory), join(directory, "current.log"));
    assertEquals(
      [...Deno.readDirSync(directory)].map((e) => e.name),
      ["petplay-2026-11-12T18-05-05-170Z.log"],
    );
  } finally {
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("isSteamFrameHost matches SteamOS/Holo on Linux ARM64 and honors env override", () => {
  assertEquals(
    isSteamFrameHost({
      os: "linux",
      arch: "aarch64",
      osRelease: 'PRETTY_NAME="SteamOS"\nVERSION_ID=0.4.5\n',
      envOverride: undefined,
    }),
    true,
  );
  assertEquals(
    isSteamFrameHost({
      os: "linux",
      arch: "x86_64",
      osRelease: 'PRETTY_NAME="SteamOS"\n',
      envOverride: undefined,
    }),
    false,
  );
  assertEquals(
    isSteamFrameHost({
      os: "linux",
      arch: "aarch64",
      osRelease: 'PRETTY_NAME="Ubuntu 24.04"\n',
      envOverride: undefined,
    }),
    false,
  );
  assertEquals(
    isSteamFrameHost({
      os: "linux",
      arch: "aarch64",
      osRelease: 'PRETTY_NAME="SteamOS"\n',
      envOverride: "0",
    }),
    false,
  );
  assertEquals(
    isSteamFrameHost({
      os: "linux",
      arch: "aarch64",
      osRelease: 'PRETTY_NAME="SteamOS"\n',
      args: ["--frame-unsafe"],
      envOverride: "1",
    }),
    false,
  );
  assertEquals(
    isSteamFrameHost({
      os: "linux",
      arch: "x86_64",
      osRelease: 'PRETTY_NAME="Arch Linux"\n',
      args: [],
      envOverride: "1",
    }),
    true,
  );
});

Deno.test("createFrameCpuGuard triggers after two consecutive pegged intervals and resets on normal CPU", () => {
  const guard = createFrameCpuGuard({ intervalMs: 30_000 });
  // One spike does not kill.
  assertEquals(
    guard({ totalCores: 1.11, maxProcess: { pid: 1, role: "overlayRenderOwner", cores: 0.98 } }),
    null,
  );
  // Returning to normal resets the strike counter.
  assertEquals(
    guard({ totalCores: 0.24, maxProcess: { pid: 2, role: "petplay", cores: 0.22 } }),
    null,
  );
  // Two consecutive pegged intervals trigger the overload exit message.
  assertEquals(
    guard({ totalCores: 1.11, maxProcess: { pid: 1, role: "overlayRenderOwner", cores: 0.98 } }),
    null,
  );
  const reason = guard({
    totalCores: 1.12,
    maxProcess: { pid: 1, role: "overlayRenderOwner", cores: 0.99 },
  });
  assertStringIncludes(reason ?? "", "overlayRenderOwner pegged 0.99 cores");
  assertStringIncludes(reason ?? "", "prevent system overload");
});
