import { assert, assertEquals } from "@std/assert";
import {
  displaySources,
  pickerLayout,
  pickerPage,
  type SourceOutput,
} from "./displaySourcePicker.tsx";

const output = (id: string, extra: Partial<SourceOutput> = {}): SourceOutput => ({
  id,
  name: id,
  ...extra,
});

Deno.test("cards: own screens with a picture, then what others share, then windows", () => {
  const cards = displaySources([
    output("window:1", {
      local: true,
      title: "Notes",
      app: "Kate",
      minimized: true,
      household: {},
    }),
    output("window:2", { local: true, title: "Code", app: "code", household: {} }),
    output("household:1", { title: "Screen 1", household: { machine: "Alice" } }),
    output("DP-1"),
    output("DP-2", { notCaptured: true }),
  ]);
  assertEquals(cards.map((c) => [c.id, c.title, c.detail, c.preview]), [
    ["DP-1", "DP-1", undefined, { id: "DP-1", output: "DP-1" }],
    ["DP-2", "DP-2", "Not captured", undefined],
    ["household:1", "Screen 1", "Shared by Alice", undefined],
    ["window:1", "Notes", "Kate, Minimized", undefined],
    ["window:2", "Code", "code", { id: "window:2" }],
  ]);
});

Deno.test("a display scaled down gets fewer cards of the same size", () => {
  const full = pickerLayout(0.889, 0.5, 1);
  assertEquals([full.cols, full.rows], [4, 3]);
  const small = pickerLayout(0.889, 0.5, 0.75);
  assertEquals([small.cols, small.rows], [3, 2]);
  assert(Math.abs(small.pixelSize * 0.75 - full.pixelSize) < 1e-9);
  const tiny = pickerLayout(0.889, 0.5, 0.1);
  assertEquals([tiny.cols, tiny.rows], [2, 2]);
  // It always covers exactly the panel.
  assert(Math.abs(tiny.width * tiny.pixelSize - 0.889) < 0.002);
});

Deno.test("pages leave a place for the next button and wrap around", () => {
  const all = Array.from({ length: 13 }, (_, i) => i);
  assertEquals(pickerPage(all.slice(0, 12), 12, 0).shown.length, 12);
  assertEquals(pickerPage(all, 12, 0), { shown: all.slice(0, 11), page: 0, pages: 2 });
  assertEquals(pickerPage(all, 12, 1).shown, [11, 12]);
  assertEquals(pickerPage(all, 12, 2).page, 0);
});
