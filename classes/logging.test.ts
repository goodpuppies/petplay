import { assertEquals, assertExists } from "@std/assert";
import { join } from "@std/path";
import {
  formatJsonlEntryText,
  getLogConfig,
  getPetplayLogger,
  initLogging,
  parseLogSpec,
  parseSinceTimestamp,
  queryJsonlLogs,
  setLogLevel,
} from "./logging.ts";

Deno.test("parseLogSpec parses default level and category overrides", () => {
  const parsed = parseLogSpec("info,petplay.webxr.overlay=debug,stageforge:warn");
  assertEquals(parsed.defaultLevel, "info");
  assertEquals(parsed.rules, [
    { category: ["petplay", "webxr", "overlay"], level: "debug" },
    { category: ["stageforge"], level: "warning" },
  ]);
});

Deno.test("parseSinceTimestamp supports relative durations and ISO timestamps", () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  assertEquals(parseSinceTimestamp("30s", now), now - 30_000);
  assertEquals(parseSinceTimestamp("5m", now), now - 300_000);
  assertEquals(parseSinceTimestamp("2h", now), now - 7_200_000);
  assertEquals(parseSinceTimestamp("2026-12-02T11:59:00.000Z", now), now - 60_000);
});

Deno.test("initLogging writes JSONL records and supports dynamic level changes and querying", () => {
  const dir = Deno.makeTempDirSync({ prefix: "petplay-log-test-" });
  const jsonlPath = join(dir, "current.jsonl");
  try {
    initLogging({
      actor: "webxr",
      jsonlPath,
      consoleFormat: "silent",
      defaultLevel: "info",
    });

    const overlayLog = getPetplayLogger(["webxr", "overlay"]);
    const pacerLog = getPetplayLogger(["webxr", "pacer"]);

    overlayLog.debug("filtered out before level bump");
    overlayLog.info("overlay ready {width}x{height}", { width: 3560, height: 3560 });
    pacerLog.warning("vsync missed", { skipped: 2 });

    // Dynamically raise verbosity for overlay only.
    setLogLevel("petplay.webxr.overlay", "debug");
    overlayLog.debug("now visible", { frame: 42 });
    pacerLog.debug("still filtered out");

    const cfg = getLogConfig();
    assertEquals(cfg.actor, "webxr");
    assertEquals(cfg.overrides["petplay.webxr.overlay"], "debug");

    const all = queryJsonlLogs({ jsonlPath });
    assertEquals(all.exists, true);
    assertEquals(all.count, 3);
    assertEquals(all.entries[0].msg, "overlay ready 3560x3560");
    assertEquals(all.entries[0].props, { width: 3560, height: 3560 });
    assertEquals(all.entries[0].actor, "webxr");
    assertEquals(all.entries[2].msg, "now visible");
    assertEquals(all.entries[2].lvl, "debug");

    const warns = queryJsonlLogs({ jsonlPath, minLevel: "warn" });
    assertEquals(warns.count, 1);
    assertEquals(warns.entries[0].cat, "petplay.webxr.pacer");

    const byCat = queryJsonlLogs({ jsonlPath, category: "petplay.webxr.overlay" });
    assertEquals(byCat.count, 2);

    const bySearch = queryJsonlLogs({ jsonlPath, search: "3560" });
    assertEquals(bySearch.count, 1);

    const text = formatJsonlEntryText(warns.entries[0]);
    assertExists(text);
    assertEquals(text.includes("WRN [petplay.webxr.pacer] (webxr) vsync missed skipped=2"), true);
  } finally {
    initLogging({ jsonlPath: null, consoleFormat: "silent" });
    Deno.removeSync(dir, { recursive: true });
  }
});
