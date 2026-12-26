import { assert, assertEquals } from "@std/assert";
import { emojiPng, emojiTexture, leadingEmoji } from "./emoji.ts";

Deno.test("emoji: single ones, sequences, flags and skin tones have a picture", () => {
  for (const emoji of ["🤝", "❤️", "❤", "🇫🇮", "👨‍💻", "👨🏽‍💻", "🏳️‍🌈", "1️⃣", "👋🏿"]) {
    for (const style of ["noto", "twemoji"] as const) {
      const texture = emojiTexture(emoji, style);
      assert(texture !== null && texture.startsWith(`emoji:${style}/`), `${emoji} ${texture}`);
      assertEquals([...emojiPng(texture)!.subarray(0, 4)], [0x89, 0x50, 0x4E, 0x47], emoji);
    }
  }
  assertEquals(emojiTexture("👋🏿"), emojiTexture("👋"));
  for (const other of ["", "a", "1", "🤝🤝", "constructor"]) {
    assertEquals(emojiTexture(other), null);
  }
  // Only Twemoji has a woman in a suit levitating.
  assert(emojiTexture("🕴️‍♀️", "noto")?.startsWith("emoji:twemoji/"));
  assertEquals(emojiPng("wallpaper"), null);
  assertEquals(emojiPng("emoji:noto/zz"), null);
});

Deno.test("emoji: found at the start of a text", () => {
  assertEquals(leadingEmoji("🤝 Ellie connected"), { emoji: "🤝", rest: "Ellie connected" });
  assertEquals(leadingEmoji("👨‍💻coding"), { emoji: "👨‍💻", rest: "coding" });
  for (const text of ["", "Ellie 🤝", "1 left", "© someone"]) {
    assertEquals(leadingEmoji(text), null);
  }
});
