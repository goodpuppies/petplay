import { assertEquals } from "@std/assert";
import { getHandButtons, setHandButtons, setHandsBusy, takenHandButtons } from "./handButtons.ts";

Deno.test("a gesture takes the buttons until each is let go after it", () => {
  setHandButtons("left", { trigger: false, squeeze: true });
  assertEquals(takenHandButtons("left"), { trigger: false, squeeze: false });
  setHandsBusy(true);
  assertEquals(takenHandButtons("left"), { trigger: true, squeeze: true });
  setHandButtons("left", { trigger: true, squeeze: true });
  assertEquals(getHandButtons("left"), { trigger: true, squeeze: true });
  setHandsBusy(false);
  setHandButtons("left", { trigger: false, squeeze: true });
  assertEquals(takenHandButtons("left"), { trigger: false, squeeze: true });
  setHandButtons("left", { trigger: false, squeeze: false });
  assertEquals(takenHandButtons("left"), { trigger: false, squeeze: false });
  setHandButtons("left", null);
});
