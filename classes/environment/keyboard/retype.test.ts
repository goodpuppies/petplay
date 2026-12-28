import { assertEquals } from "@std/assert";
import { captureKeyboard, focusedKeyboard, focusKeyboard } from "./keyboardFocus.ts";
import { retype } from "./retype.ts";
import { applyTextKey } from "./textKeys.ts";
import type { KeyboardLogicEvent } from "./types.ts";

Deno.test("only what differs is typed again", () => {
  assertEquals(retype("I see the staff", "I see the styles in", "I see the staff"), {
    over: "aff",
    text: "yles in",
  });
  assertEquals(retype("", "Hello", ""), { over: "", text: "Hello" });
  // A letter with its accent is one Backspace.
  assertEquals(retype("cafe\u0301", "cafe", "cafe\u0301"), { over: "e\u0301", text: "e" });
});

Deno.test("nothing of the user's is erased", () => {
  assertEquals(retype("", "two words more", "too words"), { over: "", text: "more" });
  assertEquals(retype("", "two words", "too words"), { over: "", text: "" });
});

Deno.test("a key or a click elsewhere ends what may be typed over", () => {
  const local: KeyboardLogicEvent[] = [];
  const type = focusedKeyboard((event) => void local.push(event));
  const say = (text: string, over?: string) => {
    local.length = 0;
    type({ kind: "text", text, over });
    return local.map((event) => event.kind === "text" ? [event.over ?? "", event.text] : event);
  };
  assertEquals(say("Hello word"), [["", "Hello word"]]);
  assertEquals(say("Hello world", "Hello word"), [["d", "ld"]]);
  assertEquals(say("Hello world", "Hello world"), []);
  type({ kind: "key", scanCode: 0x1e, scanCodeHex: "1E", pressed: true });
  assertEquals(say("Hello wood", "Hello world"), []);
  assertEquals(say("Hello wood now", "Hello wood"), [["", " now"]]);
  focusKeyboard("display", null);
  assertEquals(say("Hello wool", "Hello wood now"), []);
  // Another place has its own text.
  say("one");
  const field: KeyboardLogicEvent[] = [];
  const release = captureKeyboard((event) => void field.push(event), () => {});
  type({ kind: "text", text: "two", over: "one" });
  release();
  assertEquals(field, []);
});

Deno.test("PetPlay's own text fields type over as well", () => {
  assertEquals(applyTextKey("my word", { kind: "text", text: "ld", over: "d" }), {
    text: "my world",
  });
});
