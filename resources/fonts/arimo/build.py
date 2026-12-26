#!/usr/bin/env python3
"""Make Arimo's text atlas (arimo.fnt, arimo.png) and its character set for the Glyph bake.

    python3 resources/fonts/arimo/build.py Arimo-Regular.ttf

The atlas has the format of the Roboto one in threewebxrwebgpudeno. Its glyphs are plain signed
distance fields, drawn by ../material-icons/add-glyphs.py; advances keep their fractions, so text
is as wide as Arial's. README.md says where the font file comes from.
"""
import importlib.util
import json
import sys
from pathlib import Path

import numpy as np
from fontTools.ttLib import TTFont
from PIL import Image

sys.dont_write_bytecode = True
HERE = Path(__file__).parent
SET = HERE.parents[2] / "utils/glyph-bake/arimo.set"
spec = importlib.util.spec_from_file_location("add_glyphs", HERE.parent / "material-icons/add-glyphs.py")
add_glyphs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(add_glyphs)

SIZE, PAD, RANGE, ATLAS_WIDTH = 80, 2, 4, 1024
CODES = [
    *range(0x20, 0x7F), *range(0xA1, 0xAD), *range(0xAE, 0x100),
    0x2013, 0x2014, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2026, 0x20AC,
]


def kernings(ttf, cmap, scale):
    """The font's kerning between printable ASCII characters, from its GPOS pair tables."""
    gpos = ttf["GPOS"].table
    lookups = {i for r in gpos.FeatureList.FeatureRecord if r.FeatureTag == "kern"
               for i in r.Feature.LookupListIndex}
    tables = [t for i in sorted(lookups) for t in gpos.LookupList.Lookup[i].SubTable]

    def value(table, left, right):
        """None if the table does not have the pair."""
        if left not in table.Coverage.glyphs:
            return None
        if table.Format == 1:
            pairs = table.PairSet[table.Coverage.glyphs.index(left)].PairValueRecord
            found = next((p for p in pairs if p.SecondGlyph == right), None)
            return found and getattr(found.Value1, "XAdvance", 0)
        record = table.Class1Record[table.ClassDef1.classDefs.get(left, 0)] \
            .Class2Record[table.ClassDef2.classDefs.get(right, 0)]
        return getattr(record.Value1, "XAdvance", 0)

    out = []
    for first in range(0x20, 0x7F):
        for second in range(0x20, 0x7F):
            found = (value(t, cmap[first], cmap[second]) for t in tables)
            amount = next((v for v in found if v is not None), 0) * scale
            if abs(amount) >= 0.5:
                out.append({"first": first, "second": second, "amount": round(amount, 3)})
    return out


def main(ttf_path):
    ttf = TTFont(ttf_path)
    cmap, glyph_set, order = ttf.getBestCmap(), ttf.getGlyphSet(), ttf.getGlyphOrder()
    scale = SIZE / ttf["head"].unitsPerEm
    ascent, descent = ttf["hhea"].ascent * scale, ttf["hhea"].descent * scale
    base = round(ascent)
    chars, pixels = [], []
    x = y = row_height = 0
    for code in CODES:
        name = cmap[code]
        pen = add_glyphs.FlattenPen(glyph_set)
        glyph_set[name].draw(pen)
        char = {"id": code, "index": order.index(name), "char": chr(code), "width": 0, "height": 0,
                "xoffset": 0, "yoffset": 0, "xadvance": round(glyph_set[name].width * scale, 3),
                "chnl": 15, "x": 0, "y": 0, "page": 0}
        chars.append(char)
        if not pen.contours:
            continue
        xs = [px for c in pen.contours for px, _ in c]
        ys = [py for c in pen.contours for _, py in c]
        width = round((max(xs) - min(xs)) * scale) + 2 * PAD
        height = round((max(ys) - min(ys)) * scale) + 2 * PAD
        left = round(min(xs) * scale) - PAD
        top = round(base - max(ys) * scale) - PAD
        distance, inside = add_glyphs.render_sdf(
            pen.contours, width, height,
            lambda col, row: ((left + col) / scale, (base - top - row) / scale), RANGE)
        value = np.clip(0.5 + np.where(inside, distance, -distance) * scale / RANGE, 0, 1)
        if x + width > ATLAS_WIDTH:
            x, y, row_height = 0, y + row_height + 2, 0
        char.update(width=width, height=height, xoffset=left, yoffset=top, x=x, y=y)
        pixels.append((x, y, np.round(value * 255).astype(np.uint8).reshape(height, width)))
        x += width + 2
        row_height = max(row_height, height)

    atlas_height = y + row_height
    atlas = np.zeros((atlas_height, ATLAS_WIDTH, 4), dtype=np.uint8)
    atlas[..., 3] = 255
    for x, y, glyph in pixels:
        atlas[y:y + glyph.shape[0], x:x + glyph.shape[1], :3] = glyph[..., None]
    Image.fromarray(atlas, "RGBA").save(HERE / "arimo.png", optimize=True)
    (HERE / "arimo.fnt").write_text(json.dumps({
        "pages": ["arimo.png"],
        "chars": chars,
        "info": {"face": "Arimo-Regular", "size": SIZE, "bold": 0, "italic": 0,
                 "charset": [chr(code) for code in CODES], "unicode": 1, "stretchH": 100,
                 "smooth": 1, "aa": 1, "padding": [PAD] * 4, "spacing": [0, 0]},
        "common": {"lineHeight": round(ascent - descent), "base": base, "scaleW": ATLAS_WIDTH,
                   "scaleH": atlas_height, "pages": 1, "packed": 0, "alphaChnl": 0, "redChnl": 0,
                   "greenChnl": 0, "blueChnl": 0},
        "distanceField": {"fieldType": "msdf", "distanceRange": RANGE},
        "kernings": kernings(ttf, cmap, scale),
    }))
    SET.write_text(",".join(f"U+{code:04X}" for code in CODES))
    print(f"{len(CODES)} characters, atlas {ATLAS_WIDTH}x{atlas_height}")


main(sys.argv[1])
