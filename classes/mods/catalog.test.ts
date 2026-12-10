import { assertEquals, assertMatch } from "@std/assert";
import { listMods, parseManifest } from "./catalog.ts";
import { placeAfter } from "./registry.ts";

const dir = new URL("file:///mods/example/");

Deno.test("mod manifest: entries resolve inside the mod's folder", () => {
  const mod = parseManifest(
    "example",
    dir,
    "user",
    JSON.stringify({ name: "Example", description: "d", entries: { settings: "settings.tsx" } }),
  );
  assertEquals(mod.error, null);
  assertEquals(mod.name, "Example");
  assertEquals(mod.entries, { settings: "file:///mods/example/settings.tsx" });
});

Deno.test("mod manifest: the folder name stands in for a missing name", () => {
  assertEquals(parseManifest("example", dir, "user", "{}").name, "example");
});

Deno.test("mod manifest: bad manifests are listed with a reason, not thrown", () => {
  assertMatch(parseManifest("x", dir, "user", "{").error ?? "", /not JSON/);
  assertMatch(parseManifest("x", dir, "user", "[]").error ?? "", /must be an object/);
  assertMatch(
    parseManifest("x", dir, "user", JSON.stringify({ entries: { nope: "a.tsx" } })).error ?? "",
    /unknown surface/,
  );
  assertMatch(
    parseManifest("x", dir, "user", JSON.stringify({ entries: { wrist: "../escape.tsx" } }))
      .error ?? "",
    /inside the mod's folder/,
  );
});

Deno.test("built-in mods: the VRChat mod is found with its entries", () => {
  const vrc = listMods().find((mod) => mod.id === "vrc" && mod.source === "builtin");
  assertEquals(vrc?.error, null);
  assertEquals(Object.keys(vrc?.entries ?? {}).sort(), ["settings", "wrist"]);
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
