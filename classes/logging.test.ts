import { assertEquals, assertExists } from "@std/assert";
import { join } from "@std/path";
import { migrateExistingLogs } from "./logRedaction.ts";
import { buildMirroredJsonlEntry } from "./runLog.ts";
import {
  clearRedactedValues,
  formatJsonlEntryText,
  getLogConfig,
  getPetplayLogger,
  initLogging,
  logNotice,
  parseLogSpec,
  parseSinceTimestamp,
  queryJsonlLogs,
  redact,
  registerRedactedValue,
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

Deno.test("logging redacts sensitive fields, patterns, explicit redact() values, and registered names", () => {
  const dir = Deno.makeTempDirSync({ prefix: "petplay-log-redact-test-" });
  const jsonlPath = join(dir, "current.jsonl");
  try {
    initLogging({
      actor: "peers",
      jsonlPath,
      consoleFormat: "silent",
      defaultLevel: "info",
      redaction: { homeDir: "/home/alice", username: "alice" },
    });
    registerRedactedValue("Scaruri", "<user>");

    const log = getPetplayLogger("peers");
    log.info("peer joined {peerName} at {path} direct {addr}", {
      peerName: "Scaruri",
      displayName: "ElectronicFreezer",
      userId: "vrchat:usr_8189982b-61b9-4275-9df5-62e4765b4c3c",
      worldName: "Velune",
      appKey: "petplay.overlay",
      key: "Enter",
      path: "/home/alice/.config/petplay/settings.json",
      addr: "ip:185.174.25.104:57998",
      lan: "ip:192.168.1.136:5353",
      explicit: redact("super-secret", "secret"),
    });

    const res = queryJsonlLogs({ jsonlPath });
    assertEquals(res.count, 1);
    const entry = res.entries[0]!;
    const serialized = JSON.stringify(entry);

    assertEquals(serialized.includes("Scaruri"), false);
    assertEquals(serialized.includes("ElectronicFreezer"), false);
    assertEquals(serialized.includes("usr_8189982b"), false);
    assertEquals(serialized.includes("Velune"), false);
    assertEquals(serialized.includes("/home/alice"), false);
    assertEquals(serialized.includes("185.174.25.104"), false);
    assertEquals(serialized.includes("super-secret"), false);

    // Diagnostic fields remain intact.
    assertEquals(entry.props?.appKey, "petplay.overlay");
    assertEquals(entry.props?.key, "Enter");
    assertEquals(entry.props?.lan, "ip:192.168.1.136:5353");
    assertEquals(entry.props?.displayName, "<redacted>");
    assertEquals(entry.props?.explicit, "<redacted:secret>");
  } finally {
    clearRedactedValues();
    initLogging({ jsonlPath: null, consoleFormat: "silent" });
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("migrateExistingLogs retroactively sanitizes preexisting .log and .jsonl files once", () => {
  const root = Deno.makeTempDirSync({ prefix: "petplay-log-migrate-test-" });
  const logsDirectory = join(root, "logs");
  const stateDirectory = join(root, "state");
  Deno.mkdirSync(logsDirectory, { recursive: true });
  try {
    const oldLog = join(logsDirectory, "petplay-2026-12-10_01.log");
    const oldJsonl = join(logsDirectory, "petplay-2026-12-10_01.jsonl");
    const cleanLog = join(logsDirectory, "petplay-2026-12-11_01.log");

    Deno.writeTextFileSync(
      oldLog,
      [
        "exe /home/alice/petplay",
        "[iroh] direct link via ip:185.174.25.104:57998",
        "user vrchat:usr_8189982b-61b9-4275-9df5-62e4765b4c3c",
      ].join("\n") + "\n",
    );
    Deno.writeTextFileSync(
      oldJsonl,
      JSON.stringify({
        ts: "2026-12-10T01:00:00.000Z",
        lvl: "info",
        cat: "petplay.peers",
        pid: 1,
        msg: "joined",
        props: {
          displayName: "Scaruri",
          worldName: "Velune",
          appKey: "petplay.overlay",
        },
      }) + "\n",
    );
    Deno.writeTextFileSync(cleanLog, "ordinary log line\n");

    const first = migrateExistingLogs({
      logsDirectory,
      stateDirectory,
      redact: { homeDir: "/home/alice", username: "alice" },
    });
    assertEquals(first, { skipped: false, scanned: 3, rewritten: 2 });

    const sanitizedLog = Deno.readTextFileSync(oldLog);
    assertEquals(sanitizedLog.includes("/home/alice"), false);
    assertEquals(sanitizedLog.includes("185.174.25.104"), false);
    assertEquals(sanitizedLog.includes("8189982b"), false);

    const sanitizedJsonl = JSON.parse(Deno.readTextFileSync(oldJsonl).trim());
    assertEquals(sanitizedJsonl.props.displayName, "<redacted>");
    assertEquals(sanitizedJsonl.props.worldName, "<redacted>");
    assertEquals(sanitizedJsonl.props.appKey, "petplay.overlay");

    // Second run is skipped via the versioned state marker.
    const second = migrateExistingLogs({ logsDirectory, stateDirectory });
    assertEquals(second, { skipped: true, scanned: 0, rewritten: 0 });
  } finally {
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("buildMirroredJsonlEntry skips duplicate LogTape lines and captures redacted stdio", () => {
  // Already emitted by LogTape's console sink -> skip so current.jsonl has no duplicates.
  assertEquals(
    buildMirroredJsonlEntry("INF [petplay.main] main actor started", {
      cat: "petplay.stdio",
      pid: 42,
      stream: "stdout",
    }),
    null,
  );
  assertEquals(
    buildMirroredJsonlEntry("\x1b[32mINF\x1b[0m \x1b[2m[petplay.host]\x1b[0m hi", {
      cat: "petplay.stdio",
      pid: 42,
      stream: "stdout",
    }),
    null,
  );

  // Non-LogTape stdout/stderr lines are captured with inferred levels and redaction.
  const r3f = buildMirroredJsonlEntry(
    "[R3F] Error while unmounting root: TypeError: xrManager.removeEventListener is not a function",
    { cat: "petplay.stdio", pid: 42, stream: "stdout" },
  );
  assertExists(r3f);
  assertEquals(r3f.lvl, "error");
  assertEquals(r3f.cat, "petplay.stdio");

  const iroh = buildMirroredJsonlEntry(
    "[iroh] direct link via ip:185.174.25.104:57998",
    { cat: "petplay.stdio", pid: 42, stream: "stdout" },
  );
  assertExists(iroh);
  assertEquals(iroh.lvl, "info");
  assertEquals(iroh.msg.includes("185.174.25.104"), false);
  assertEquals(iroh.msg.includes("ip:<redacted>:57998"), true);
});

Deno.test("notice level: between info and warning, with its look, and by category", () => {
  const dir = Deno.makeTempDirSync({ prefix: "petplay-log-notice-test-" });
  const jsonlPath = join(dir, "current.jsonl");
  try {
    initLogging({ jsonlPath, consoleFormat: "silent", spec: "notice,petplay.loud=info,petplay.quiet=warn" });
    getPetplayLogger("a").info("hidden info");
    logNotice("a", "{fps} fps", { fps: 40 }, { kind: "error", id: "low-fps" });
    getPetplayLogger("loud").info("shown info");
    logNotice("quiet", "hidden notice");
    getPetplayLogger("quiet").warning("shown warning");
    const { entries } = queryJsonlLogs({ jsonlPath });
    assertEquals(entries.map((e) => [e.lvl, e.msg]), [
      ["notice", "40 fps"],
      ["info", "shown info"],
      ["warning", "shown warning"],
    ]);
    assertEquals(entries[0].hud, { kind: "error", id: "low-fps" });
    assertEquals(entries[0].props, { fps: 40 });
    assertEquals(formatJsonlEntryText(entries[0]).includes("NTC [petplay.a]"), true);
    assertEquals(queryJsonlLogs({ jsonlPath, minLevel: "notice" }).count, 2);
    assertEquals(
      buildMirroredJsonlEntry("NTC [petplay.a] 40 fps", { cat: "x", pid: 1, stream: "stdout" }),
      null,
    );
  } finally {
    initLogging({ jsonlPath: null, consoleFormat: "silent" });
    Deno.removeSync(dir, { recursive: true });
  }
});
