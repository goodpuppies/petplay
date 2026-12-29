import { assertEquals } from "@std/assert";
import { truncateText, truncateTextSync, wrapText, wrapLinesSync } from "./wrapText.ts";

// One unit per character keeps the expected breaks readable.
const measure = (line: string) => Promise.resolve(line.length);

Deno.test("wrapText breaks at the last space that fits", async () => {
  assertEquals(
    await wrapText("the quick brown fox jumps", 10, measure),
    "the quick\nbrown fox\njumps",
  );
});

Deno.test("wrapText keeps short text, existing newlines and overlong words", async () => {
  assertEquals(await wrapText("short", 10, measure), "short");
  assertEquals(await wrapText("a b\nc d", 10, measure), "a b\nc d");
  assertEquals(
    await wrapText("tiny supercalifragilistic end", 10, measure),
    "tiny\nsupercalifragilistic\nend",
  );
});

Deno.test("truncateText keeps what fits and ellipsizes the rest", async () => {
  assertEquals(await truncateText("short", 10, measure), "short");
  assertEquals(await truncateText("the quick brown fox", 10, measure), "the quick…");
  assertEquals(await truncateText("abcdefghijkl", 5, measure), "abcd…");
});

Deno.test("truncateTextSync matches truncateText synchronously", () => {
  const measureSync = (line: string) => line.length;
  assertEquals(truncateTextSync("short", 10, measureSync), "short");
  assertEquals(truncateTextSync("the quick brown fox", 10, measureSync), "the quick…");
  assertEquals(truncateTextSync("abcdefghijkl", 5, measureSync), "abcd…");
});

const wrap = (text: string, width: number, lines = 2) =>
  wrapLinesSync(text, width, lines, (line) => line.length);

Deno.test("wrapLinesSync breaks at spaces, inside long words, and cuts what is left", () => {
  assertEquals(wrap("short", 10), "short");
  assertEquals(wrap("two words here", 9), "two words\nhere");
  assertEquals(wrap("fox_ears_v3.blend", 12), "fox_ears_v3.\nblend");
  assertEquals(wrap("one two three four five six", 9), "one two\nthree...");
  assertEquals(wrap("", 9), "");
});
