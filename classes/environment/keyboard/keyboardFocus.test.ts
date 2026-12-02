import { assertEquals } from "@std/assert";
import {
  clearKeyboardFocus,
  focusedKeyboard,
  focusKeyboard,
  keyboardFocusOwner,
  releaseKeyboard,
  setSceneKeyboard,
  typeLikeSceneKeyboard,
} from "./keyboardFocus.ts";
import type { KeyboardSink } from "./types.ts";

Deno.test("the keyboard follows the display clicked last, and returns when it goes", () => {
  const typed: string[] = [];
  const sink = (name: string): KeyboardSink => () => void typed.push(name);
  const keyboard = focusedKeyboard(sink("local"));
  const key = { kind: "key", scanCodeHex: "1E" } as Parameters<KeyboardSink>[0];

  keyboard(key);
  focusKeyboard("display-remote", sink("cachyos"));
  keyboard(key);
  // Another display's release does not take the focus.
  releaseKeyboard("display-other");
  keyboard(key);
  // Clicking a local display gives it back.
  focusKeyboard("display-local", null);
  keyboard(key);
  focusKeyboard("display-remote", sink("cachyos"));
  releaseKeyboard("display-remote");
  keyboard(key);

  assertEquals(typed, ["local", "cachyos", "cachyos", "local", "local"]);
});

Deno.test("a clicked display, local or remote, has the keyboard until a click elsewhere", () => {
  clearKeyboardFocus();
  assertEquals(keyboardFocusOwner(), null);
  focusKeyboard("display-local", null);
  assertEquals(keyboardFocusOwner(), "display-local");
  focusKeyboard("display-remote", () => {});
  assertEquals(keyboardFocusOwner(), "display-remote");
  clearKeyboardFocus();
  assertEquals(keyboardFocusOwner(), null);
  focusKeyboard("display-local", null);
  releaseKeyboard("display-local");
  assertEquals(keyboardFocusOwner(), null);
});

Deno.test("an outside keyboard types through the scene's routed keyboard", () => {
  const key = { kind: "key", scanCodeHex: "1E" } as Parameters<KeyboardSink>[0];
  setSceneKeyboard(null);
  assertEquals(typeLikeSceneKeyboard(key), false);
  const typed: unknown[] = [];
  setSceneKeyboard((event) => void typed.push(event));
  assertEquals(typeLikeSceneKeyboard(key), true);
  assertEquals(typed, [key]);
  setSceneKeyboard(null);
});
