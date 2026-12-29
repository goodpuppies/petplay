import { assertEquals } from "@std/assert";
import { FI_KEYS } from "../../classes/environment/keyboard/fiLayout.ts";
import { US_KEYS } from "../../classes/environment/keyboard/usLayout.ts";
import {
  keyCommands,
  LinuxTextTyper,
  plainTypography,
  strokesFor,
} from "../classes/input/linuxTextTyper.ts";

const fi = strokesFor(FI_KEYS, "´`¨^~");
const us = strokesFor(US_KEYS);

Deno.test("text becomes the keys of the desktop's layout", () => {
  assertEquals(keyCommands("aÄ", fi), ["K,1E,1\nK,1E,0", "K,2A,1\nK,28,1\nK,28,0\nK,2A,0"]);
  assertEquals(keyCommands("@", us), ["K,2A,1\nK,03,1\nK,03,0\nK,2A,0"]);
  assertEquals(keyCommands("@", fi), ["K,E038,1\nK,03,1\nK,03,0\nK,E038,0"]);
  assertEquals(keyCommands(" ", us), ["K,39,1\nK,39,0"]);
});

Deno.test("text a layout has no keys for is left to the clipboard", () => {
  assertEquals(keyCommands("ä", us), null);
  assertEquals(keyCommands("日本", fi), null);
  assertEquals(keyCommands("↑", us), null);
  // A dead key would sit there waiting for a letter.
  assertEquals(keyCommands("^", fi), null);
});

Deno.test("printed quotes and dashes become the ones on a keyboard", () => {
  assertEquals(plainTypography("It’s “so” – yes…"), 'It\'s "so" - yes...');
});

Deno.test("typing over erases what was really typed, in order", async () => {
  const written: string[] = [];
  const typer = new LinuxTextTyper((commands) => void written.push(commands));
  const back = "K,0E,1\nK,0E,0";
  // "…" was typed as three dots.
  await Promise.all([typer.type("", "a…"), typer.type("", "b")]);
  assertEquals(written, [back, back, back, back, back]);
});

Deno.test("a key pressed after text waits for it, and is pressed at once otherwise", async () => {
  const written: string[] = [];
  const typer = new LinuxTextTyper((commands) => void written.push(commands));
  typer.afterText(() => written.push("shift"));
  assertEquals(written, ["shift"]);
  const typing = typer.type("", "ab");
  typer.afterText(() => written.push("enter down"));
  typer.afterText(() => written.push("enter up"));
  await typing;
  await new Promise((resolve) => setTimeout(resolve, 0));
  const back = "K,0E,1\nK,0E,0";
  assertEquals(written, ["shift", back, back, "enter down", "enter up"]);
});
