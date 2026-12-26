#!/usr/bin/env python3
"""Make emoji.pack: build.py NotoColorEmoji.ttf (the CBDT version; needs fontTools and Pillow).

The font has a PNG per emoji. The pack has them smaller, with an index `classes/emoji.ts` reads:
its length (u32, little endian), the index as JSON, `{"1f468-200d-1f4bb": [offset, length]}` with
offsets from its end, and the PNGs. Skin tones are left out, and U+FE0F is never in a key.
"""
import io
import json
import struct
import sys
from pathlib import Path

from fontTools.ttLib import TTFont
from PIL import Image

HEIGHT = 72
SKIN_TONES = range(0x1F3FB, 0x1F400)

font = TTFont(sys.argv[1])
bitmaps = font["CBDT"].strikeData[0]
glyphs = {(code,): name for code, name in font.getBestCmap().items() if code != 0xFE0F}

# Emoji of several characters (flags, families, professions) are ligatures of their glyphs.
by_glyph = {}
for codes, name in glyphs.items():
    by_glyph.setdefault(name, codes)
for lookup in font["GSUB"].table.LookupList.Lookup:
    for table in lookup.SubTable:
        table = getattr(table, "ExtSubTable", table)
        if table.LookupType != 4:
            continue
        for first, ligatures in table.ligatures.items():
            for ligature in ligatures:
                parts = [by_glyph.get(name) for name in [first, *ligature.Component]]
                if None not in parts:
                    glyphs.setdefault(sum(parts, ()), ligature.LigGlyph)

index, data = {}, bytearray()
for codes, name in sorted(glyphs.items()):
    if name not in bitmaps or codes == (0x20,) or any(code in SKIN_TONES for code in codes):
        continue
    # Digits and the like are only there as parts of keycaps.
    if len(codes) == 1 and codes[0] < 0xA0:
        continue
    image = Image.open(io.BytesIO(bitmaps[name].imageData)).convert("RGBA")
    image = image.resize((round(image.width * HEIGHT / image.height), HEIGHT), Image.LANCZOS)
    png = io.BytesIO()
    image.quantize(128, Image.Quantize.FASTOCTREE).save(png, "PNG", optimize=True)
    index["-".join(f"{code:x}" for code in codes)] = [len(data), png.tell()]
    data += png.getvalue()

head = json.dumps(index, separators=(",", ":")).encode()
(Path(__file__).parent / "emoji.pack").write_bytes(struct.pack("<I", len(head)) + head + data)
print(f"{len(index)} emoji, {(len(head) + len(data)) / 1e6:.1f} MB")
