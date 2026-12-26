import { assertEquals } from "@std/assert";
import { applyTextKey } from "../keyboard/textKeys.ts";
import type { KeyboardLogicEvent } from "../keyboard/types.ts";
import { searchSettings } from "./settingsSearch.ts";

const pages = [
  { id: "general", path: "General" },
  { id: "hud-position", path: "HUD Messages / Position" },
];
const entries = [
  { page: "general", title: "Grab Smoothing", hint: "Steadies laser grabs" },
  { page: "general", title: "Haptics", hint: "Vibrate on hover" },
  { page: "general", title: "Lasers", hint: "Aiming beams on both hands" },
  { page: "hud-position", title: "Height", hint: "Up from the middle" },
  { page: "gone", title: "Laser of a mod that is off", hint: "" },
];
const titles = (query: string) =>
  searchSettings(query, pages, entries).map((h) => h.title ?? h.path);

Deno.test("settings search: names come before hints, and only pages that are there", () => {
  assertEquals(titles("laser"), ["Lasers", "Grab Smoothing"]);
  assertEquals(titles("  "), []);
  assertEquals(titles("nothing like it"), []);
});

Deno.test("settings search: words can be from the title, the hint and the page", () => {
  assertEquals(titles("messages height"), ["Height"]);
  assertEquals(titles("VIBRATE"), ["Haptics"]);
  assertEquals(titles("position"), ["HUD Messages / Position", "Height"]);
});

Deno.test("text keys: characters, backspace, enter and escape", () => {
  const key = (scanCodeHex: string, char?: string, pressed: boolean | undefined = true) =>
    ({ kind: "key", scanCode: 0, scanCodeHex, char, pressed }) as KeyboardLogicEvent;
  assertEquals(applyTextKey("ha", key("19", "p")), { text: "hap" });
  assertEquals(applyTextKey("ha", key("19", "p", false)), { text: "ha" });
  assertEquals(applyTextKey("ha", key("39", " ")), { text: "ha " });
  assertEquals(applyTextKey("ha", key("0E")), { text: "h" });
  assertEquals(applyTextKey("ha", key("1C")), { action: "submit" });
  assertEquals(applyTextKey("ha", key("01")), { action: "cancel" });
  assertEquals(applyTextKey("ha", key("3B")), { text: "ha" });
  assertEquals(applyTextKey("ha", { kind: "modifier", modifier: "shift", active: true }), {
    text: "ha",
  });
});
