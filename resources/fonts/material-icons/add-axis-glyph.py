#!/usr/bin/env python3
"""Draw PetPlay's own `axis` icon (three arrows from one point) into MaterialIcons-Regular.ttf.

    python3 resources/fonts/material-icons/add-axis-glyph.py

Material Icons has no axis gizmo. It goes at U+F8F0, which that font leaves free, so both icon
pipelines (`add-glyphs.py` and the Glyph bake) take it like any other icon. Running it again
redraws it.
"""
import math
from pathlib import Path

from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

TTF = Path(__file__).parent / "MaterialIcons-Regular.ttf"
CODEPOINT = 0xF8F0
NAME = "petplayAxis"
# In font units, 512 to the em, as Material's own: strokes are 2/24 em wide.
CENTER = (256, 199)
LENGTH, HEAD_LENGTH, HEAD_HALF, STROKE_HALF = 262, 84, 66, 21

font = TTFont(TTF)
points = []
for degrees in (90, -30, -150):  # clockwise, as TrueType wants an outer contour
    angle = math.radians(degrees)
    along = (math.cos(angle), math.sin(angle))
    left = (-along[1], along[0])
    neck = LENGTH - HEAD_LENGTH
    for a, l in [
        (neck, STROKE_HALF), (neck, HEAD_HALF), (LENGTH, 0), (neck, -HEAD_HALF),
        (neck, -STROKE_HALF), (STROKE_HALF / math.tan(math.radians(60)), -STROKE_HALF),
    ]:
        points.append(tuple(
            round(CENTER[i] + along[i] * a + left[i] * l) for i in range(2)
        ))

pen = TTGlyphPen(None)
pen.moveTo(points[0])
for point in points[1:]:
    pen.lineTo(point)
pen.closePath()
glyph = pen.glyph()
if NAME not in font.getGlyphOrder():
    font.setGlyphOrder([*font.getGlyphOrder(), NAME])
font["glyf"][NAME] = glyph
glyph.recalcBounds(font["glyf"])
font["hmtx"][NAME] = (512, glyph.xMin)
for table in font["cmap"].tables:
    if table.isUnicode():
        table.cmap[CODEPOINT] = NAME
font.save(TTF)
print(f"U+{CODEPOINT:04X} {NAME}: {glyph.xMin},{glyph.yMin} to {glyph.xMax},{glyph.yMax}")
