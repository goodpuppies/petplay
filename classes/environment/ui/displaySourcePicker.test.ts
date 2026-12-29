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

Deno.test("cards: this machine's screens and windows with a picture, then what others share", () => {
  const cards = displaySources([
    output("household:1", { title: "Screen 1", household: { machine: "Alice" } }),
    output("window:1", {
      kind: "window",
      local: true,
      title: "Notes",
      app: "Kate",
      minimized: true,
      household: {},
    }),
    output("window:2", { kind: "window", local: true, title: "Code", app: "code", household: {} }),
    output("DP-1"),
    output("DP-2", { notCaptured: true }),
  ]);
  assertEquals(cards.map((c) => [c.id, c.kind, c.title, c.detail, c.preview]), [
    ["window:1", "window", "Notes", "Kate, Minimized", undefined],
    ["window:2", "window", "Code", "code", { id: "window:2" }],
    ["DP-1", "screen", "DP-1", undefined, { id: "DP-1", output: "DP-1" }],
    ["DP-2", "screen", "DP-2", "Not captured", undefined],
    ["household:1", "screen", "Screen 1", "Shared by Alice", undefined],
  ]);
});

Deno.test("a window's card is half a screen's, and a smaller display gets fewer of the same size", () => {
  const some = { screens: 2, windows: 16 };
  const full = pickerLayout(0.889, 0.5, 1, some);
  assertEquals([full.cols, full.screenRows, full.windowRows], [4, 1, 4]);
  const small = pickerLayout(0.889, 0.5, 0.75, some);
  assertEquals([small.cols, small.screenRows, small.windowRows], [3, 1, 2]);
  assert(Math.abs(small.pixelSize * 0.75 - full.pixelSize) < 1e-9);
  // Nothing hangs over the panel, however small, narrow or full.
  for (const [w, h, scale] of [[0.889, 0.5, 1], [0.889, 0.5, 0.1], [0.5, 0.889, 1]]) {
    for (const count of [some, { screens: 30, windows: 1 }, { screens: 9, windows: 0 }]) {
      const at = pickerLayout(w, h, scale, count);
      const rows = at.screenRows * 2 + at.windowRows;
      const heading = count.windows > 0 ? 30 : 0;
      assert(rows * at.rowHeight + (rows - 1) * 12 + heading + 32 <= at.height);
      assert(at.screenRows > 0 && (count.windows === 0 || at.windowRows >= 2));
      assert(Math.abs(at.width * at.pixelSize - w) < 0.002);
    }
  }
});

Deno.test("pages: the next button takes a place, and every source is on some page", () => {
  const list = (n: number, from = 0) => Array.from({ length: n }, (_, i) => from + i);
  const places = { screens: 4, windows: 8 };
  const one = pickerPage({ screens: list(4), windows: list(8, 100) }, places, 0);
  assertEquals([one.screens.length, one.windows.length, one.pages], [4, 8, 1]);
  const all = { screens: list(9), windows: list(9, 100) };
  const seen = new Set<number>();
  const { pages } = pickerPage(all, places, 0);
  for (let page = 0; page < pages; page++) {
    const view = pickerPage(all, places, page);
    assert(view.screens.length <= 4 && view.windows.length <= 7);
    for (const id of [...view.screens, ...view.windows]) seen.add(id);
  }
  assertEquals([pages, seen.size], [3, 18]);
  assertEquals(pickerPage(all, places, pages).page, 0);
  assertEquals(pickerPage({ screens: list(9), windows: [] }, { screens: 8, windows: 0 }, 0), {
    screens: list(7),
    windows: [],
    page: 0,
    pages: 2,
  });
});
