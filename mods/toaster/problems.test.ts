import { assertEquals } from "@std/assert";
import type { JsonlLogEntry } from "@petplay/classes/logging.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { problemFrom, Problems } from "./problems.ts";

const entry = (cat: string, lvl: JsonlLogEntry["lvl"], msg = "text"): JsonlLogEntry => ({
  ts: "2026-12-26T00:00:00.000Z",
  lvl,
  cat,
  pid: 1,
  msg,
});
const say = (cat: string, lvl: JsonlLogEntry["lvl"], msg?: string) => {
  const problem = problemFrom(entry(cat, lvl, msg));
  return problem && `${problem.part} ${problem.what}`;
};

Deno.test("problems: log lines become the part that has trouble", () => {
  assertEquals(
    say("stageforge.postal", "warning", "actor display_overlay_host@1a-2b died; removing it"),
    "Desktop screens stopped working",
  );
  assertEquals(
    say("stageforge.postman", "error", "uncaught error in actor webxr: x is not a function"),
    "The VR scene ran into an error",
  );
  assertEquals(say("petplay.webxr.overlay", "warning"), "The VR picture had a hiccup");
  assertEquals(
    say("petplay.webxr.overlay", "warning", "settingsUi actor failed to start; falling back"),
    "The Settings window had a hiccup",
  );
  assertEquals(
    say("petplay.host", "warning", "SteamVR worker error ignored"),
    "The SteamVR connection had a hiccup",
  );
  assertEquals(say("petplay.main.supervisor", "error"), "The SteamVR connection ran into an error");
  assertEquals(
    say("petplay.mods", "error", "mod dice failed to start: Error: no"),
    "The mod dice did not start",
  );
  assertEquals(
    say("petplay.host", "error", "mod worker file:///home/a/mods/dice/bad.ts failed; PetPlay"),
    "The mod dice ran into an error",
  );
  assertEquals(say("petplay.mods.dice", "error"), "The mod dice ran into an error");
  assertEquals(say("petplay.something", "error"), "Some part of PetPlay ran into an error");
  assertEquals(say("petplay.webxr", "info"), null);
  assertEquals(
    say("stageforge.route", "error", "missing-function for SUBSCRIBE on webxr@1"),
    null,
    "messages between actors are not the user's business",
  );
});

Deno.test("problems: told once, again when worse or when it does not stop", () => {
  const problems = new Problems();
  const at = (now: number, lvl: JsonlLogEntry["lvl"], msg?: string) => {
    for (let i = 0; i < 100; i++) problems.add(entry("petplay.peers", lvl, msg), DEFAULT_CONFIG);
    return problems.take(now).map((message) => message.text);
  };
  assertEquals(at(0, "warning"), ["Connecting to other people had a hiccup"]);
  assertEquals(at(1_000, "warning"), []);
  assertEquals(at(2_000, "error"), ["Connecting to other people ran into an error"]);
  assertEquals(at(30_000, "error"), []);
  assertEquals(at(63_000, "error"), [
    "Connecting to other people failed again. You can send logs in Settings → Install",
  ]);
  for (let now = 120_000; now < 3_600_000; now += 60_000) assertEquals(at(now, "error"), []);
  assertEquals(at(5_000_000, "warning"), ["Connecting to other people had a hiccup"]);
});

Deno.test("problems: many at once are one, and the settings decide what counts", () => {
  const problems = new Problems();
  for (const cat of ["petplay.peers", "petplay.webxr", "petplay.openvr"]) {
    problems.add(entry(cat, "error"), DEFAULT_CONFIG);
  }
  assertEquals(problems.take(0).map((m) => m.text), ["Several parts of PetPlay ran into errors"]);
  const config = {
    ...DEFAULT_CONFIG,
    level: "error" as const,
    channels: { "petplay.mods": "off" as const },
  };
  problems.add(entry("petplay.vrchatLink", "warning"), config);
  problems.add(entry("petplay.mods", "error", "mod dice failed to start"), config);
  assertEquals(problems.take(1), []);
});

Deno.test("problems: parts stopping because PetPlay or SteamVR closes are no news", () => {
  const died = (problems: Problems, part = "overlay_renderer") =>
    problems.add(
      entry("stageforge.postal", "warning", `actor ${part}@1a-2b died; removing it`),
      DEFAULT_CONFIG,
    );
  for (
    const closing of [
      entry("petplay.host", "info", "received SIGTERM; shutting down"),
      entry("petplay.host", "info", "restart requested: user requested restart; shutting down"),
      entry("petplay.openvr", "info", "OpenVR runtime is exiting (event 700, 32 event(s) drained)"),
    ]
  ) {
    const problems = new Problems();
    // One part can be gone just before the log says why.
    died(problems);
    assertEquals(problems.takeSettled(0), []);
    problems.follow(closing);
    died(problems, "display_overlay_host");
    assertEquals(problems.takeSettled(200), []);
    assertEquals(problems.takeSettled(5_000), []);
    problems.follow(
      entry("petplay.main.supervisor", "info", "SteamVR available; attaching OpenVR actors"),
    );
    died(problems);
    assertEquals(problems.takeSettled(6_000), []);
    assertEquals(problems.takeSettled(7_000).length, 1, "with SteamVR back it is news again");
  }
  const problems = new Problems();
  died(problems);
  assertEquals(problems.takeSettled(0), []);
  assertEquals(problems.takeSettled(1_000).map((m) => m.text), ["The VR picture stopped working"]);
});
