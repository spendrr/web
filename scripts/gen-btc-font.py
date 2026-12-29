#!/usr/bin/env python3
"""Writes public/fonts/spendrr-btc-{500,700}.ttf: one glyph, U+20BF, the
mark of the chat money button (ChatPanel.tsx BtcGlyph) drawn as a digit of Space
Grotesk: their height (700 units), the stroke of that weight, square corners.
Standard library only and deterministic: the build stays reproducible."""

import math
import struct
from pathlib import Path

SKEW = math.tan(math.radians(12))
HEIGHT = 700  # of the digits
STROKES = {500: 100, 700: 122}  # between the digits' upright and level strokes at that weight
TOP, BOTTOM = 6.5, 17.5  # SVG y of the outer strokes of the bowls
LEFT, RIGHT = 45, 100  # side bearings; more on the right, where the lean brings the bowls close to the digit


def arc(cx, cy, r):
    """Right half circle, top to bottom, as a polyline."""
    return [(cx + r * math.cos(a), cy + r * math.sin(a)) for a in (math.radians(-90 + 180 * i / 16) for i in range(17))]


LINES = [
    [(9, 6.5), (9, 17.5)],
    [(9, 6.5), *arc(13, 9.1, 2.6), (9, 11.7)],
    [(9, 11.7), *arc(13.8, 14.6, 2.9), (9, 17.5)],
    [(11.6, 3.6), (11.6, 6.5)],
    [(11.6, 17.5), (11.6, 20.4)],
]


def capsule(a, b, half):
    """A stroked segment with round ends, for the pieces of an arc. Every contour
    turns the same way, so overlapping ones add up under the nonzero rule."""
    angle = math.atan2(b[1] - a[1], b[0] - a[0])
    points = []
    for centre, start in ((b, angle - math.pi / 2), (a, angle + math.pi / 2)):
        for i in range(9):
            t = start + math.pi * i / 8
            points.append((centre[0] + half * math.cos(t), centre[1] + half * math.sin(t)))
    return points


def bar(a, b, half):
    """A stroked straight segment with square ends, running past the point only
    where a corner is: not where an arc goes on from it."""
    length = math.hypot(b[0] - a[0], b[1] - a[1])
    ux, uy = (b[0] - a[0]) / length * half, (b[1] - a[1]) / length * half
    ea, eb = (0 if p[0] > 12 else 1 for p in (a, b))
    return [
        (b[0] + eb * ux + uy, b[1] + eb * uy - ux),
        (b[0] + eb * ux - uy, b[1] + eb * uy + ux),
        (a[0] - ea * ux - uy, a[1] - ea * uy + ux),
        (a[0] - ea * ux + uy, a[1] - ea * uy - ux),
    ]


def contours(stroke):
    scale = (HEIGHT - stroke) / (BOTTOM - TOP)
    half = stroke / 2 / scale
    straight = lambda a, b: math.isclose(a[0], b[0]) and a[0] < 12 or math.isclose(a[1], b[1]) and 9 in (a[0], b[0])
    raw = [(bar if straight(a, b) else capsule)(a, b, half) for line in LINES for a, b in zip(line, line[1:])]
    skewed = [[(x - SKEW * y, y) for x, y in c] for c in raw]
    left = min(x for c in skewed for x, _ in c)
    return [[(round((x - left) * scale) + LEFT, round((BOTTOM + half - y) * scale)) for x, y in c] for c in skewed]


def glyph(cs):
    xs = [x for c in cs for x, _ in c]
    ys = [y for c in cs for _, y in c]
    box = (min(xs), min(ys), max(xs), max(ys))
    out = struct.pack(">hhhhh", len(cs), *box)
    end = -1
    for c in cs:
        end += len(c)
        out += struct.pack(">H", end)
    out += struct.pack(">H", 0)  # no instructions
    n = sum(len(c) for c in cs)
    # On-curve points with 16-bit deltas; the first flag also says they overlap.
    out += bytes([0x41]) + bytes([0x01]) * (n - 1)
    for axis in (0, 1):
        prev = 0
        for c in cs:
            # Font y points up, so the SVG order comes out mirrored for every
            # contour alike.
            for p in c:
                out += struct.pack(">h", p[axis] - prev)
                prev = p[axis]
    return out + b"\0" * (-len(out) % 4), box, n


def checksum(data):
    data += b"\0" * (-len(data) % 4)
    return sum(struct.unpack(">%dI" % (len(data) // 4), data)) & 0xFFFFFFFF


def build(weight):
    cs = contours(STROKES[weight])
    data, (x0, y0, x1, y1), points = glyph(cs)
    advance = x1 + RIGHT
    ascent, descent = max(y1, 1000), min(y0, -300)

    # .notdef is empty, glyph 1 is the mark.
    loca = struct.pack(">HHH", 0, 0, len(data) // 2)
    hmtx = struct.pack(">HhHh", 500, 0, advance, x0)
    head = struct.pack(">IIIIHHqqhhhhHHhhh", 0x00010000, 0x00010000, 0, 0x5F0F3CF5, 3, 1000, 0, 0, x0, y0, x1, y1, 0, 8, 2, 0, 0)
    hhea = struct.pack(">IhhhHhhhhhhhhhhhH", 0x00010000, ascent, descent, 0, advance, 0, 0, x1, 1, 0, 0, 0, 0, 0, 0, 0, 2)
    maxp = struct.pack(">IHHHHHHHHHHHHHH", 0x00010000, 2, points, len(cs), 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0)
    post = struct.pack(">IIhhIIIII", 0x00030000, 0, -100, 50, 0, 0, 0, 0, 0)
    # cmap: one format 4 subtable for U+20BF.
    sub = struct.pack(">HHHHHHH", 4, 32, 0, 4, 4, 1, 0)
    sub += struct.pack(">HHHHHhhHH", 0x20BF, 0xFFFF, 0, 0x20BF, 0xFFFF, 1 - 0x20BF, 1, 0, 0)
    cmap = struct.pack(">HHHHI", 0, 1, 3, 1, 12) + sub
    names = {1: "Spendrr BTC", 2: "Regular", 4: "Spendrr BTC", 6: "SpendrrBTC"}
    records, strings = b"", b""
    for key, value in names.items():
        encoded = value.encode("utf-16-be")
        records += struct.pack(">HHHHHH", 3, 1, 0x409, key, len(encoded), len(strings))
        strings += encoded
    name = struct.pack(">HHH", 0, len(names), 6 + len(records)) + records + strings
    os2 = struct.pack(
        ">HhHHHhhhhhhhhhhh10sIIII4sHHHhhhHH",
        1, advance, weight, 5, 0, 650, 600, 0, 75, 650, 600, 0, 350, 50, 300, 0,
        b"\0" * 10, 0, 0, 0, 0, b"SPDR", 0x40, 0x20BF, 0x20BF, ascent, descent, 0, ascent, -descent,
    ) + struct.pack(">II", 1, 0)

    tables = {b"OS/2": os2, b"cmap": cmap, b"glyf": data, b"head": head, b"hhea": hhea, b"hmtx": hmtx, b"loca": loca, b"maxp": maxp, b"name": name, b"post": post}
    n = len(tables)
    power = int(math.log2(n))
    header = struct.pack(">IHHHH", 0x00010000, n, (1 << power) * 16, power, n * 16 - (1 << power) * 16)
    offset = 12 + 16 * n
    directory, body, head_at = b"", b"", 0
    for tag, table in sorted(tables.items()):
        if tag == b"head":
            head_at = offset
        directory += struct.pack(">4sIII", tag, checksum(table), offset, len(table))
        padded = table + b"\0" * (-len(table) % 4)
        body += padded
        offset += len(padded)
    font = bytearray(header + directory + body)
    font[head_at + 8 : head_at + 12] = struct.pack(">I", (0xB1B0AFBA - checksum(bytes(font))) & 0xFFFFFFFF)
    return bytes(font)


if __name__ == "__main__":
    fonts = Path(__file__).resolve().parent.parent / "public/fonts"
    for weight in STROKES:
        out = fonts / f"spendrr-btc-{weight}.ttf"
        out.write_bytes(build(weight))
        print(out, out.stat().st_size, "bytes")
