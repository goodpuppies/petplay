#!/usr/bin/env python3
"""Draw the notice icons: `python3 mods/system/toaster/icons/build.py` (needs rsvg-convert)."""
import subprocess
from pathlib import Path

GREY, BLUE, RED, AMBER, YELLOW = "#646464", "#1690ff", "#c00000", "#f08c00", "#ffcc14"
SIZE = 96


def badge(colour, sign):
    return f'<circle cx="16" cy="16" r="14.2" fill="none" stroke="{GREY}" stroke-width="1.8"/>' \
        f'<circle cx="16" cy="16" r="10.6" fill="{colour}"/>{sign}'


def stroke(path, width, colour="#fff"):
    return f'<path d="{path}" fill="none" stroke="{colour}" stroke-width="{width}" ' \
        'stroke-linecap="round" stroke-linejoin="round"/>'


ARROW = f'<path d="M12.6 7.6 C5.6 8.8 .8 13.6 1 19.6 C1.2 25 5.2 28.6 10.4 28.8 L10.4 32 ' \
    f'L20.4 25.3 L10.4 18 L10.4 23 C7.4 23 5.4 21.4 5.2 18.4 C5 14.2 7.6 10 12.6 7.6 Z" fill="{BLUE}"/>'

ICONS = {
    "generic": f'<path d="M16 .8 C10.6 .8 7 4.8 7 9.6 C7 15.4 12 17.4 12.4 22 L19.6 22 C20 17.4 25 15.4 25 9.6 '
    f'C25 4.8 21.4 .8 16 .8 Z" fill="{YELLOW}"/>' + stroke("M9.2 9.6 C9.2 7 10 5.4 11.6 4.2", 1.1, "#fff36a") +
    f'<path d="M11.8 23.4 h8.4 v2.1 h-8.4 Z M11.8 27 h8.4 v2.1 h-8.4 Z M14 30.1 h4 l-1 1.5 h-2 Z" fill="{GREY}"/>',
    "error": badge(RED, stroke("M12.4 12.4 L19.6 19.6 M19.6 12.4 L12.4 19.6", 3)),
    "warning": badge(AMBER, stroke("M16 10.2 V17", 3) + '<circle cx="16" cy="21.6" r="1.7" fill="#fff"/>'),
    "hint": badge(BLUE, stroke("M12.8 12.8 C12.8 9.4 19.4 9.4 19.4 13 C19.4 15.2 16 15.6 16 18", 2.5) +
                  '<circle cx="16" cy="22" r="1.6" fill="#fff"/>'),
    "undo": f'<g transform="translate(0 -1)">{ARROW}</g><g transform="rotate(180 16 16) translate(0 -1)">{ARROW}</g>',
    "cleanup": stroke("M6.4 3.6 L17 19.4 M25.6 3.6 L15 19.4", 4, GREY) +
    '<circle cx="16" cy="18" r="1.5" fill="#fff"/>' +
    f'<g fill="none" stroke="{BLUE}" stroke-width="2.3"><circle cx="9.8" cy="25.4" r="4.4"/>'
    '<circle cx="22.2" cy="25.4" r="4.4"/></g>',
}

for name, body in ICONS.items():
    svg = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">{body}</svg>'
    subprocess.run(["rsvg-convert", "-w", str(SIZE), "-h", str(SIZE), "-o", f"{name}.png"],
                   input=svg.encode(), cwd=Path(__file__).parent, check=True)
