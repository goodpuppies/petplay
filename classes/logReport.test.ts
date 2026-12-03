import { assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  buildLogReportBundle,
  clearPendingCrash,
  readLogFileSmart,
  readPendingCrash,
  recordPendingCrash,
  redactLogText,
  redactSettings,
  uploadLogReport,
} from "./logReport.ts";
import {
  createLogCollectorHandler,
  isValidReportId,
  sweepExpiredReports,
} from "./logCollectorStore.ts";

Deno.test("redactLogText scrubs home paths, usernames, and secrets while keeping diagnostics", () => {
  const raw = [
    "[petplay log] /home/alice/.local/state/petplay/logs/current.log",
    "exe /home/alice/git/petplay/petplay cwd /home/alice/git/petplay",
    "win C:\\Users\\Alice\\AppData\\Local\\PetPlay\\current.log",
    "env MY_API_TOKEN=supersecret123",
    "Authorization: Bearer abcdef1234567890xyz",
    "capture restore token present",
  ].join("\n");

  const out = redactLogText(raw, { homeDir: "/home/alice", username: "alice" });
  assertEquals(out.includes("alice"), false);
  assertEquals(out.includes("Alice"), false);
  assertEquals(out.includes("supersecret123"), false);
  assertEquals(out.includes("abcdef1234567890xyz"), false);
  assertStringIncludes(out, "~/.local/state/petplay/logs/current.log");
  assertStringIncludes(out, "C:\\Users\\<user>\\AppData\\Local\\PetPlay\\current.log");
  assertStringIncludes(out, "MY_API_TOKEN=<redacted>");
  assertStringIncludes(out, "Authorization: Bearer <redacted>");
  assertStringIncludes(out, "capture restore token present");
});

Deno.test("redactSettings scrubs token-like keys and paths in string values", () => {
  const out = redactSettings(
    {
      autoShareCrashReports: false,
      customPath: "/home/alice/stuff",
      apiToken: "secret-value",
    },
    { homeDir: "/home/alice", username: "alice" },
  );
  assertEquals(out.autoShareCrashReports, false);
  assertEquals(out.customPath, "~/stuff");
  assertEquals(out.apiToken, "<redacted>");
});

Deno.test("readLogFileSmart preserves header and tail when truncating large files", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, "big.log");
    const header = "HEADER_LINE_START\n" + "H".repeat(200) + "\n";
    const middle = "M".repeat(20_000) + "\n";
    const tail = "FINAL_CRASH_LINE\n";
    Deno.writeTextFileSync(path, header + middle + tail);

    const file = readLogFileSmart(path, "big.log", 8192);
    assertEquals(file?.truncated, true);
    assertStringIncludes(file!.content, "HEADER_LINE_START");
    assertStringIncludes(file!.content, "... [truncated ");
    assertStringIncludes(file!.content, "FINAL_CRASH_LINE");
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("pending crash record lifecycle", () => {
  const dir = Deno.makeTempDirSync();
  try {
    assertEquals(readPendingCrash(dir), null);
    recordPendingCrash(
      {
        occurredAt: "2026-12-03T12:00:00.000Z",
        exitCode: 139,
        signal: "SIGSEGV",
        summary: "exited with signal SIGSEGV",
        logPath: "/tmp/current.log",
      },
      dir,
    );
    const read = readPendingCrash(dir);
    assertEquals(read?.signal, "SIGSEGV");
    assertEquals(read?.exitCode, 139);
    clearPendingCrash(dir);
    assertEquals(readPendingCrash(dir), null);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("end-to-end upload, admin list/get/delete, rate limit, and retention sweep", async () => {
  const logs = Deno.makeTempDirSync();
  const store = Deno.makeTempDirSync();
  try {
    Deno.writeTextFileSync(
      join(logs, "current.log"),
      "started 2026-12-03T10:00:00.000Z\nexe /home/bob/petplay\nhello world\n",
    );
    Deno.writeTextFileSync(
      join(logs, "current.jsonl"),
      `${JSON.stringify({ ts: "2026-12-03T10:00:01.000Z", lvl: "info", cat: "petplay.host", pid: 1, msg: "hi" })}\n`,
    );

    let fakeNow = Date.parse("2026-12-03T12:00:00.000Z");
    const handler = createLogCollectorHandler({
      storageDir: store,
      adminToken: "top-secret-admin",
      retentionDays: 7,
      rateLimitMax: 2,
      rateLimitWindowMs: 60_000,
      now: () => fakeNow,
    });

    const localFetch: typeof fetch = (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      return handler(req, { remoteAddr: { hostname: "127.0.0.1" } });
    };

    const bundle = await buildLogReportBundle({
      trigger: "cli",
      note: "testing upload",
      directory: logs,
      includeSettings: false,
      redact: { homeDir: "/home/bob", username: "bob" },
    });
    assertEquals(bundle.files.length, 2);
    assertEquals(bundle.files[0]!.content.includes("bob"), false);

    // Upload 1 succeeds
    const uploaded = await uploadLogReport(bundle, {
      collectorUrl: "https://logs.petplay.fi",
      fetchImpl: localFetch,
    });
    assertEquals(isValidReportId(uploaded.id), true);
    assertMatch(uploaded.id, /^PP-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);

    // Admin read without token is rejected
    const unauth = await handler(new Request("https://logs.petplay.fi/v1/reports"));
    assertEquals(unauth.status, 401);

    // Admin list with valid token returns our report
    const listRes = await handler(
      new Request("https://logs.petplay.fi/v1/reports", {
        headers: { authorization: "Bearer top-secret-admin" },
      }),
    );
    assertEquals(listRes.status, 200);
    const listed = await listRes.json() as { count: number; reports: Array<{ id: string }> };
    assertEquals(listed.count, 1);
    assertEquals(listed.reports[0]!.id, uploaded.id);

    // Admin pull returns decompressed bundle
    const pullRes = await handler(
      new Request(`https://logs.petplay.fi/v1/reports/${uploaded.id}`, {
        headers: { authorization: "Bearer top-secret-admin" },
      }),
    );
    assertEquals(pullRes.status, 200);
    const pulled = await pullRes.json() as { manifest: { note?: string }; files: unknown[] };
    assertEquals(pulled.manifest.note, "testing upload");
    assertEquals(pulled.files.length, 2);

    // Upload 2 succeeds, upload 3 hits per-IP rate limit (429)
    await uploadLogReport(bundle, {
      collectorUrl: "https://logs.petplay.fi",
      fetchImpl: localFetch,
    });
    let rateLimited = false;
    try {
      await uploadLogReport(bundle, {
        collectorUrl: "https://logs.petplay.fi",
        fetchImpl: localFetch,
      });
    } catch (error) {
      assertStringIncludes(String(error), "HTTP 429");
      rateLimited = true;
    }
    assertEquals(rateLimited, true);

    // Retention sweep removes reports once past expiresAt
    assertEquals(sweepExpiredReports(store, fakeNow), 0);
    fakeNow += 8 * 86_400_000;
    assertEquals(sweepExpiredReports(store, fakeNow), 2);
  } finally {
    Deno.removeSync(logs, { recursive: true });
    Deno.removeSync(store, { recursive: true });
  }
});
