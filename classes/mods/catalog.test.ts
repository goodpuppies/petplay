import { assertEquals, assertMatch } from "@std/assert";
import { listMods, parseManifest, rescanMods, shownBuiltinModDirs } from "./catalog.ts";
import { placeAfter } from "./registry.ts";
import { applyRemoteSetting } from "../settings.ts";

const dir = new URL("file:///mods/example/");

Deno.test("mod manifest: main resolves inside the mod's folder", () => {
  const mod = parseManifest(
    "example",
    dir,
    "user",
    JSON.stringify({ name: "Example", description: "d", main: "mod.ts" }),
  );
  assertEquals(mod.error, null);
  assertEquals(mod.name, "Example");
  assertEquals(mod.main, "file:///mods/example/mod.ts");
});

Deno.test("mod manifest: the folder name stands in for a missing name", () => {
  assertEquals(parseManifest("example", dir, "user", "{}").name, "example");
});

Deno.test("mod manifest: bad manifests are listed with a reason, not thrown", () => {
  assertMatch(parseManifest("x", dir, "user", "{").error ?? "", /not JSON/);
  assertMatch(parseManifest("x", dir, "user", "[]").error ?? "", /must be an object/);
  assertMatch(
    parseManifest("x", dir, "user", JSON.stringify({ main: "../escape.ts" })).error ?? "",
    /inside the mod's folder/,
  );
});

Deno.test("built-in mods: VRChat and Better Boundary are found with their entries", () => {
  applyRemoteSetting("userMods", true);
  const mods = rescanMods();
  const vrc = mods.find((mod) => mod.id === "vrc" && mod.source === "builtin");
  assertEquals(vrc?.error, null);
  assertMatch(vrc?.main ?? "", /\/mods\/system\/vrc\/mod\.ts$/);
  const boundary = mods.find((mod) => mod.id === "better-boundary" && mod.source === "builtin");
  assertEquals(boundary?.error, null);
  assertMatch(boundary?.main ?? "", /\/mods\/utilities\/better-boundary\/mod\.ts$/);
});

Deno.test("built-in mods: Voice Typing is only there with its feature flag", () => {
  const voiceTyping = "utilities/voice-typing";
  const hidden = shownBuiltinModDirs(() => false);
  assertEquals(hidden.includes(voiceTyping), false);
  assertEquals(hidden.includes("system/vrc"), true);
  assertEquals(shownBuiltinModDirs((flag) => flag === "voiceTyping").includes(voiceTyping), true);
});

Deno.test("master mods switch off: no mods are listed (including built-in VRChat)", () => {
  applyRemoteSetting("userMods", false);
  try {
    assertEquals(rescanMods(), []);
  } finally {
    applyRemoteSetting("userMods", true);
    rescanMods();
  }
});

Deno.test("placeAfter: contributions follow their anchor, in contribution order", () => {
  const core = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const placed = placeAfter(core, [
    { id: "x", after: "a" },
    { id: "y", after: "a" },
    { id: "z", after: "x" },
    { id: "end" },
    { id: "lost", after: "missing" },
  ]);
  assertEquals(placed.map((e) => e.id), ["a", "x", "z", "y", "b", "c", "end", "lost"]);
});
