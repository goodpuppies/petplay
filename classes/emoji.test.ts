import { assert, assertEquals } from "@std/assert";
import { emojiPng, emojiTexture, leadingEmoji } from "./emoji.ts";

Deno.test("emoji: single ones, sequences, flags and skin tones have a picture", () => {
  for (const emoji of ["🤝", "❤️", "❤", "🇫🇮", "👨‍💻", "👨🏽‍💻", "🏳️‍🌈", "1️⃣", "👋🏿"]) {
    const texture = emojiTexture(emoji);
    assert(texture, emoji);
    assertEquals([...emojiPng(texture)!.subarray(0, 4)], [0x89, 0x50, 0x4E, 0x47], emoji);
  }
  assertEquals(emojiTexture("👋🏿"), emojiTexture("👋"));
  for (const other of ["", "a", "1", "🤝🤝", "constructor"]) {
    assertEquals(emojiTexture(other), null);
  }
  assertEquals(emojiPng("wallpaper"), null);
  assertEquals(emojiPng("emoji:zz"), null);
});

Deno.test("emoji: found at the start of a text", () => {
  assertEquals(leadingEmoji("🤝 Ellie connected"), { emoji: "🤝", rest: "Ellie connected" });
  assertEquals(leadingEmoji("👨‍💻coding"), { emoji: "👨‍💻", rest: "coding" });
  for (const text of ["", "Ellie 🤝", "1 left", "© someone"]) {
    assertEquals(leadingEmoji(text), null);
  }
});
