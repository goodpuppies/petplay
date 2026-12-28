import { assert, assertEquals, assertLess } from "@std/assert";
import { join } from "@std/path";
import type { JsonlLogEntry } from "@petplay/classes/logging.ts";
import { redactText } from "@petplay/classes/logRedaction.ts";
import { DEFAULT_CONFIG, levelFor, messageFromLog, sanitizeConfig } from "./config.ts";
import { Held } from "./held.ts";
import { LogTail } from "./logTail.ts";
import { encodeWav } from "@petplay/classes/environment/raylibAudioContext.ts";
import { NoticeMotion } from "./motion.ts";
import { LEAVE_MS, MAX_NOTICES, Notices } from "./notices.ts";
import { cueFor, readSound } from "./sounds.ts";
import { MESSAGE_SOUNDS } from "@petplay/classes/toasterTypes.ts";
import { decodeWav } from "./wav.ts";
import { wrapLines } from "./wrap.ts";

const entry = (cat: string, lvl: JsonlLogEntry["lvl"], msg = "text"): JsonlLogEntry => ({
  ts: "2026-12-26T00:00:00.000Z",
  lvl,
  cat,
  pid: 1,
  msg,
});

Deno.test("config: a position from before the settings, or out of view, is put right", () => {
  const old = sanitizeConfig({ corner: "top-left" });
  assertEquals([old.up, old.down, old.side], [8, 17, 27]);
  const far = sanitizeConfig({ up: 90, down: -5, side: "x" });
  assertEquals([far.up, far.down, far.side], [30, 0, 27]);
});

Deno.test("config: the longest matching channel decides the level", () => {
  const config = sanitizeConfig({
    level: "error",
    channels: { "petplay.webxr": "info", "petplay.webxr.perf": "off", nonsense: "loud" },
  });
  assertEquals(config.channels, { "petplay.webxr": "info", "petplay.webxr.perf": "off" });
  assertEquals(levelFor("petplay.webxr.overlay", config), "info");
  assertEquals(levelFor("petplay.webxr.perf", config), "off");
  assertEquals(levelFor("petplay.webxrish", config), "error");
});

Deno.test("log entries: notices keep their look, others name their channel, the rest are hidden", () => {
  const notice = { ...entry("petplay.mods.x", "notice", "hello"), hud: { kind: "undo" as const } };
  assertEquals(messageFromLog(notice, DEFAULT_CONFIG), { kind: "undo", text: "hello" });
  assertEquals(messageFromLog(entry("petplay.webxr", "info"), DEFAULT_CONFIG), null);
  assertEquals(messageFromLog(entry("petplay.webxr", "error", "bad\nstack"), DEFAULT_CONFIG), {
    kind: "error",
    text: "[webxr] bad",
  });
  assertEquals(messageFromLog(entry("stageforge.postal", "warning"), DEFAULT_CONFIG), null);
  assertEquals(messageFromLog(entry("petplay.stdio", "error"), DEFAULT_CONFIG), null);
});

Deno.test("notices: one that stays outlives time and a crowd, until it is hidden", () => {
  const notices = new Notices();
  notices.show({ id: "restart", text: "restart", stays: true }, 5, 0);
  for (let i = 0; i < 3 * MAX_NOTICES; i++) notices.show({ text: `${i}` }, 5, i);
  notices.tick(1e9);
  assertEquals(notices.get().map((n) => n.text), ["restart"]);
  assert(!notices.show({ id: "restart", text: "restart", stays: true }, 5, 1e9));
  notices.hide("restart", 1e9);
  notices.tick(1e9 + LEAVE_MS);
  assertEquals(notices.get(), []);
});

Deno.test("notices: repeats count up, progress stays until done, another look is another notice", () => {
  const notices = new Notices();
  assert(notices.show({ text: "a" }, 5, 0));
  assert(!notices.show({ text: "a" }, 5, 1000));
  assertEquals(notices.get()[0]!.count, 2);
  assertEquals(notices.get()[0]!.expiresAt, 6000);
  assert(notices.show({ id: "x", text: "loading", progress: 0.5 }, 5, 1000));
  const { key } = notices.get()[1]!;
  notices.tick(60_000);
  assertEquals(notices.get().map((n) => n.text), ["loading"]);
  assert(!notices.show({ id: "x", text: "loading", progress: 1 }, 5, 60_000));
  assertEquals(notices.get()[0]!.key, key);
  assert(notices.show({ id: "x", text: "loaded" }, 5, 60_100));
  assertEquals(notices.get().map((n) => n.text), ["loading", "loaded"]);
  notices.tick(60_100 + LEAVE_MS);
  assertEquals(notices.get().map((n) => n.text), ["loaded"]);
});

Deno.test("notices: too many make the oldest leave early", () => {
  const notices = new Notices();
  for (let i = 0; i < 40; i++) notices.show({ text: `n${i}` }, 5, 0);
  assert(notices.get().length <= 2 * MAX_NOTICES);
  notices.tick(1000);
  assertEquals(
    notices.get().map((n) => n.text),
    Array.from({ length: MAX_NOTICES }, (_, i) => `n${32 + i}`),
  );
});

Deno.test("motion: overshoots, settles in the stack, and flies out, the same at any frame rate", () => {
  const settle = (fps: number) => {
    const motion = new NoticeMotion(300);
    let furthest = Infinity;
    for (let i = 0; i < fps * 2; i++) {
      motion.step(1 / fps, 40, 10_000);
      furthest = Math.min(furthest, motion.at()[0]);
    }
    return { motion, furthest };
  };
  for (const fps of [45, 90, 144]) {
    const { motion, furthest } = settle(fps);
    // A little past its place, not a swing.
    assertLess(furthest, -10);
    assertLess(-40, furthest);
    assertLess(Math.abs(motion.at()[0]), 1);
    assertLess(Math.abs(motion.at()[1] - 40), 1);
    for (let left = 250; left > 0; left -= 1000 / fps) motion.step(1 / fps, 40, left - 1);
    assertLess(300, motion.at()[0]);
  }
});

Deno.test("wrap: breaks at words, inside long ones, and cuts the rest", () => {
  const measure = (line: string) => line.length;
  assertEquals(wrapLines("one two three", 7, 3, measure), ["one two", "three"]);
  assertEquals(wrapLines("abcdefghij", 4, 3, measure), ["abcd", "efgh", "ij"]);
  const cut = wrapLines("one two three four five six", 7, 2, measure);
  assertEquals(cut.length, 2);
  assert(cut[1]!.endsWith("...") && cut.every((line) => line.length <= 7), cut.join("|"));
});

Deno.test("log tail: only what is appended, whole lines, split characters intact", () => {
  const dir = Deno.makeTempDirSync({ prefix: "petplay-log-tail-" });
  try {
    const path = join(dir, "log.jsonl");
    const append = (bytes: Uint8Array) => Deno.writeFileSync(path, bytes, { append: true });
    const text = (value: string) => new TextEncoder().encode(value);
    append(text("old\n"));
    const tail = new LogTail(path);
    assertEquals(tail.read(), []);
    const bytes = text("yksi\nkäk");
    append(bytes.subarray(0, bytes.length - 2));
    assertEquals(tail.read(), ["yksi"]);
    append(bytes.subarray(bytes.length - 2));
    append(text("si\n"));
    assertEquals(tail.read(), ["käksi"]);
    assertEquals(tail.read(), []);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("sounds: audible, unclipped, and quiet at both ends", async () => {
  for (const name of MESSAGE_SOUNDS) {
    const samples = await readSound(name);
    const peak = samples.reduce((max, s) => Math.max(max, Math.abs(s)), 0);
    assert(peak > 0.3 && peak <= 0.96, `${name} peaks at ${peak}`);
    assertLess(Math.abs(samples[0]!), 0.01);
    assertLess(Math.abs(samples.at(-1)!), 0.02);
  }
});

Deno.test("wav: samples are read back", () => {
  const samples = Float32Array.from({ length: 100 }, (_, i) => Math.sin(i / 5) / 2);
  const decoded = decodeWav(encodeWav(samples));
  assertEquals(decoded.length, samples.length);
  decoded.forEach((sample, i) => assertLess(Math.abs(sample - samples[i]!), 1e-3));
});

Deno.test("log: a notice's own sound is found again after the log hid the home folder", () => {
  const home = (Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE"))!.replaceAll("\\", "/");
  const sound = `file://${home.startsWith("/") ? "" : "/"}${home}/mods/tea/ding.ogg`;
  const logged = { ...entry("petplay.mods.tea", "notice"), hud: { sound: redactText(sound) } };
  assertEquals(messageFromLog(logged, DEFAULT_CONFIG)?.sound, sound);
});

Deno.test("sounds: by name, and the kind's for one that is not there", async () => {
  assertEquals(await cueFor("error", "bubble2"), "hud-bubble2");
  assertEquals(await cueFor("error", "kazoo"), "hud-buzzer");
  assertEquals(await cueFor("undo", true), "hud-blip");
  assert((await cueFor("hint")).startsWith("hud-bubble"));
});

Deno.test("held: messages before the picture wait in order, updated by id, without repeats", () => {
  const held = new Held(3);
  held.add({ id: "download", text: "Downloading", progress: 0.1 });
  held.add({ text: "Connected" });
  held.add({ text: "Connected" });
  held.add({ id: "download", text: "Downloading", progress: 0.9 });
  assertEquals(held.take().map((m) => [m.text, m.progress]), [
    ["Connected", undefined],
    ["Downloading", 0.9],
  ]);
  assertEquals(held.waiting, false);
  for (const text of ["a", "b", "c", "d"]) held.add({ id: text, text });
  held.remove("c");
  assertEquals(held.take().map((m) => m.text), ["b", "d"]);
});
