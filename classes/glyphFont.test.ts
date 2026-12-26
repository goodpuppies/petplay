import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { ICON_CODEPOINTS } from "./environment/ui/icons.tsx";
import { parseGlyphFont } from "./glyphFont.ts";

const load = (name: string) =>
  parseGlyphFont(Deno.readFileSync(new URL(`../resources/fonts/glyph/${name}`, import.meta.url)));

Deno.test("the baked Roboto has Slug data for every UI character", () => {
  const roboto = load("roboto.font.glb");
  assertEquals(roboto.pages.length, 1);
  assertEquals(roboto.pages[0]!.curves.width, 4096);
  // 190 code points, less the space, which has no outline.
  assertEquals(roboto.glyphs.size, 189);
  assertEquals(roboto.gapsFilled, 1, "the one packer gap in this bake");
  const at = roboto.glyphs.get("@".codePointAt(0)!)!;
  // Same bounds utils/glyph-bake/check_slug.py decodes and fontTools reports.
  [0.055, -0.221, 0.848, 0.699].forEach((v, i) => assertAlmostEquals(at.bounds[i]!, v, 1e-3));
  assert(at.horizontalBands > 0 && at.verticalBands > 0);
});

Deno.test("the baked icons have every icon of the UI", () => {
  const icons = load("icons.font.glb");
  // A missing one is drawn as nothing. How to bake: markdown/glyph-portable-text.md.
  const missing = Object.entries(ICON_CODEPOINTS)
    .filter(([, code]) => !icons.glyphs.has(code)).map(([name]) => name);
  assertEquals(missing, []);
  assertEquals(icons.gapsFilled, 0);
  const arrow = icons.glyphs.get(0xE5C4)!;
  [0.166, 0.166, 0.834, 0.834].forEach((v, i) => assertAlmostEquals(arrow.bounds[i]!, v, 1e-3));
});

Deno.test("the baked Arimo has every character of its text atlas", () => {
  const arimo = load("arimo.font.glb");
  const atlas = JSON.parse(
    Deno.readTextFileSync(new URL("../resources/fonts/arimo/arimo.fnt", import.meta.url)),
  ) as { chars: { id: number; width: number }[] };
  for (const { id, width } of atlas.chars) assertEquals(arimo.glyphs.has(id), width > 0);
});
