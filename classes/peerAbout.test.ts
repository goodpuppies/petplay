import { assertEquals } from "@std/assert";
import { readPeerAbout, shortVersion } from "./peerAbout.ts";

Deno.test("readPeerAbout: keeps only what is expected", () => {
  assertEquals(readPeerAbout({ version: "v0.0.88", avatarGps: "works", more: 1 }), {
    version: "v0.0.88",
    avatarGps: "works",
  });
  assertEquals(readPeerAbout({ version: "v0.0.88", avatarGps: "maybe" })?.avatarGps, null);
  for (const answer of [null, "v1", {}, { version: 1 }, { version: "" }, { version: "a\nb" }]) {
    assertEquals(readPeerAbout(answer), null);
  }
  assertEquals(readPeerAbout({ version: "v".repeat(65) }), null);
});

Deno.test("shortVersion: the release, and how far past it", () => {
  assertEquals(shortVersion("v0.0.88"), "v0.0.88");
  assertEquals(shortVersion("v0.0.88-dirty"), "v0.0.88");
  assertEquals(shortVersion("v0.0.88-3-g82e1e6a-dirty"), "v0.0.88+3");
  assertEquals(shortVersion("unknown"), "unknown");
});
