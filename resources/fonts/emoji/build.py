#!/usr/bin/env python3
"""Make the emoji packs (needs Pillow, and fontTools for Noto):

    build.py noto NotoColorEmoji.ttf       (the CBDT version, which has a PNG per emoji)
    build.py twemoji twemoji-17.0.3/assets/72x72

A pack is an index and PNGs 72 pixels high, read by `classes/emoji.ts`: the index's length (u32,
little endian), the index as JSON, `{"1f468-200d-1f4bb": [offset, length]}` with offsets from its
end, and the PNGs. Skin tones are left out, and U+FE0F is never in a key.
"""
import io
import json
import struct
import sys
from pathlib import Path

from PIL import Image

HEIGHT = 72
SKIN_TONES = range(0x1F3FB, 0x1F400)


def noto(path):
    from fontTools.ttLib import TTFont

    font = TTFont(path)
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
    return {codes: bitmaps[name].imageData for codes, name in glyphs.items() if name in bitmaps}


def twemoji(folder):
    return {
        tuple(code for code in (int(part, 16) for part in file.stem.split("-")) if code != 0xFE0F):
            file.read_bytes()
        for file in Path(folder).glob("*.png")
    }


def write(name, pictures):
    index, data, stored = {}, bytearray(), {}
    for codes, png in sorted(pictures.items()):
        # Digits and the like are only there as parts of keycaps.
        if any(code in SKIN_TONES for code in codes) or (len(codes) == 1 and codes[0] < 0xA0):
            continue
        image = Image.open(io.BytesIO(png)).convert("RGBA")
        if image.height != HEIGHT:
            image = image.resize((round(image.width * HEIGHT / image.height), HEIGHT), Image.LANCZOS)
        out = io.BytesIO()
        image.quantize(128, Image.Quantize.FASTOCTREE).save(out, "PNG", optimize=True)
        # Noto has some of them under two names.
        if out.getvalue() not in stored:
            stored[out.getvalue()] = [len(data), out.tell()]
            data += out.getvalue()
        index["-".join(f"{code:x}" for code in codes)] = stored[out.getvalue()]
    head = json.dumps(index, separators=(",", ":")).encode()
    path = Path(__file__).parent / f"{name}.pack"
    path.write_bytes(struct.pack("<I", len(head)) + head + data)
    print(f"{name}: {len(index)} emoji, {(len(head) + len(data)) / 1e6:.1f} MB")


write(sys.argv[1], {"noto": noto, "twemoji": twemoji}[sys.argv[1]](sys.argv[2]))
