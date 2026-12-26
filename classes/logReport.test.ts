import { assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  buildLogReportBundle,
  clearPendingCrash,
  readLogFileSmart,
  readPendingCrash,
  recordPendingCrash,
  redactLiveHealth,
  redactLogText,
  redactSettings,
  takeUnannouncedCrash,
  uploadLogReport,
} from "./logReport.ts";
import { collectIdentityNames, logLineRedactor } from "./logRedaction.ts";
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

Deno.test("redactLogText scrubs VRChat IDs, peer public IPs, and extra display names", () => {
  const raw = [
    "user vrchat:usr_8189982b-61b9-4275-9df5-62e4765b4c3c",
    "world wrld_127d7a39-0525-47cc-be1b-37f4a47c3836:92650~hidden(usr_7075a095-61cf-4db6-9a7d-5fc91445ff44)",
    "topic vrc-inst-94323b28868f7b8ee55547ce2068ca6d",
    "[iroh] direct link via ip:185.174.25.104:57998 (lan ip:192.168.1.136:5353)",
    "[peerPatch] ElectronicFreezer sent classes/foo.ts",
  ].join("\n");

  const out = redactLogText(raw, { extraNames: ["ElectronicFreezer"] });
  assertEquals(out.includes("8189982b"), false);
  assertEquals(out.includes("127d7a39"), false);
  assertEquals(out.includes("94323b28868f7b8ee55547ce2068ca6d"), false);
  assertEquals(out.includes("185.174.25.104"), false);
  assertEquals(out.includes("ElectronicFreezer"), false);
  assertStringIncludes(out, "vrchat:usr_<redacted>");
  assertStringIncludes(out, "wrld_<redacted>");
  assertStringIncludes(out, "vrc-inst-<redacted>");
  assertStringIncludes(out, "ip:<redacted>:57998");
  assertStringIncludes(out, "ip:192.168.1.136:5353");
  assertStringIncludes(out, "[peerPatch] <user> sent classes/foo.ts");
});

Deno.test("redactLogText scrubs machine names, in any case and in names made from them", () => {
  const options = { homeDir: null, username: "alice", machineNames: ["HOMEPC", "localhost"] };
  const raw = [
    "[householdDesktops] HOMEPC:1: no frame",
    "display HOMEPC2, homepc.local, \\\\HOMEPC\\share",
    "alice@HOMEPC \x1b[32mHOMEPC\x1b[0m",
    JSON.stringify({ msg: "a\nHOMEPC up" }),
    "HOMEPCS on localhost:3987",
  ].join("\n");
  const out = redactLogText(raw, options);
  assertEquals(/homepc(?!s)/i.test(out), false, out);
  assertEquals(out.includes("alice"), false);
  assertStringIncludes(out, "<machine>:1: no frame");
  assertStringIncludes(out, "HOMEPCS on localhost:3987");
  assertEquals(redactLogText(out, options), out, "a second pass changes nothing");
  // By default, the machine this runs on.
  const own = Deno.hostname();
  if (own.length >= 3 && own !== "localhost") {
    assertEquals(redactLogText(`on ${own}`).includes(own), false);
  }
});

Deno.test("redactLogText scrubs Windows homes in JSON text and URLs, and public addresses", () => {
  const options = { homeDir: "C:\\Users\\Alice Doe", username: "Alice Doe", machineNames: [] };
  const raw = [
    JSON.stringify({ path: "C:\\Users\\Alice Doe\\x.png", other: "D:\\Users\\Bob\\y" }),
    "at file:///C:/Users/Alice%20Doe/petplay/main.ts and c:\\users\\alice doe\\z",
    "peer 185.174.25.104:57998 [2a01:4f8::1]:443 lan 192.168.1.5:80 driver 32.0.15.6094",
  ].join("\n");
  const out = redactLogText(raw, options);
  assertEquals(/alice|doe|bob|185\.174|2a01/i.test(out), false, out);
  assertStringIncludes(out, "192.168.1.5:80 driver 32.0.15.6094");
});

Deno.test("logLineRedactor finds a name split over two chunks", () => {
  const redactor = logLineRedactor({ machineNames: ["HOMEPC"] });
  const encode = (text: string) => new TextEncoder().encode(text);
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  assertEquals(decode(redactor.push(encode("one\non HOM"))), "one\n");
  assertEquals(decode(redactor.push(encode("EPC\nlast HOMEPC"))), "on <machine>\n");
  assertEquals(decode(redactor.flush()), "last <machine>");
});

Deno.test("machines, window titles and names used as keys are scrubbed from health and settings", () => {
  const health = {
    desktops: [{ key: "BobPC:0", machine: "BobPC", shown: true }],
    shared: [{ kind: "window", windowId: "7", name: "Private chat" }, { name: "DP-1" }],
  };
  const names = new Set<string>();
  collectIdentityNames(health, names);
  assertEquals([...names], ["BobPC"]);
  const out = JSON.stringify(redactLiveHealth(health, { extraNames: [...names] }));
  assertEquals(/BobPC|Private/.test(out), false, out);
  assertStringIncludes(out, "DP-1");
  assertEquals(redactSettings({ sharedSoundVolumes: { BobPC: 0.5 } }), {
    sharedSoundVolumes: { "<redacted:1>": 0.5 },
  });
});

Deno.test("redactLiveHealth strips peer/user identities while preserving diagnostics", () => {
  const sample = {
    ok: true,
    actors: [
      {
        name: "peers",
        health: {
          ok: true,
          details: {
            self: {
              userId: "vrchat:usr_8189982b-61b9-4275-9df5-62e4765b4c3c",
              displayName: "Scaruri",
            },
            worldName: "Velune",
            instanceId: "wrld_127d7a39-0525-47cc-be1b-37f4a47c3836:92650",
            instanceTopic: "vrc-inst-94323b28868f7b8ee55547ce2068ca6d",
            publicKey: "super-long-key",
            fingerprint: "9f9f-0cf7-c7bc",
            peers: [
              {
                personId: "vrchat:usr_7075a095-61cf-4db6-9a7d-5fc91445ff44",
                displayName: "ElectronicFreezer",
                trust: "trusted",
                inInstance: true,
                pinnedFingerprint: null,
              },
            ],
          },
        },
      },
    ],
  };

  const out = redactLiveHealth(sample) as typeof sample;
  const serialized = JSON.stringify(out);
  assertEquals(serialized.includes("Scaruri"), false);
  assertEquals(serialized.includes("ElectronicFreezer"), false);
  assertEquals(serialized.includes("Velune"), false);
  assertEquals(serialized.includes("super-long-key"), false);
  assertEquals(serialized.includes("9f9f-0cf7-c7bc"), false);
  const details = out.actors[0]!.health.details;
  assertEquals(details.self.displayName, "<redacted>");
  assertEquals(details.peers[0]!.trust, "trusted");
  assertEquals(details.peers[0]!.inInstance, true);
  assertEquals(details.peers[0]!.pinnedFingerprint, null);
});

Deno.test("buildLogReportBundle includePrevious attaches up to 3 most recent archived runs", async () => {
  const logs = Deno.makeTempDirSync();
  try {
    Deno.writeTextFileSync(join(logs, "current.log"), "current\n");
    for (const stamp of ["2026-12-10_01", "2026-12-11_01", "2026-12-12_01", "2026-12-13_01"]) {
      Deno.writeTextFileSync(join(logs, `petplay-${stamp}.log`), `run ${stamp}\n`);
    }
    const bundle = await buildLogReportBundle({
      trigger: "ui",
      directory: logs,
      includePrevious: true,
      includeSettings: false,
    });
    assertEquals(
      bundle.files.map((f) => f.name),
      [
        "current.log",
        "petplay-2026-12-13_01.log",
        "petplay-2026-12-12_01.log",
        "petplay-2026-12-11_01.log",
      ],
    );
  } finally {
    Deno.removeSync(logs, { recursive: true });
  }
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
    assertEquals(takeUnannouncedCrash(dir)?.signal, "SIGSEGV");
    assertEquals(takeUnannouncedCrash(dir), null, "told once, not on every start");
    assertEquals(readPendingCrash(dir)?.signal, "SIGSEGV", "but its logs can still be shared");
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
