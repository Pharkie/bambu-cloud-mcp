#!/usr/bin/env python3
"""Render the toolpaths of a sliced Bambu .3mf plate to a PNG (isometric or top view).

usage: render_plate.py SLICED.3mf OUT.png [--plate 1] [--view iso|top] [--bed 256]

Reads Metadata/plate_N.gcode from the 3MF, draws every extrusion move coloured by height on a
bed grid, and prints a JSON summary (layers, height, extrusion length, bounds). Needs only Pillow.
"""
import argparse, json, math, re, sys, zipfile

from PIL import Image, ImageDraw

MOVE = re.compile(r"^G[01]\s")
AXIS = re.compile(r"([XYZE])(-?\d*\.?\d+)")


def parse(gcode):
    x = y = z = 0.0
    relative_e = True
    segs = []  # (x0, y0, x1, y1, z)
    feature = ""
    for line in gcode.splitlines():
        if line.startswith("; FEATURE:"):
            feature = line[10:].strip()
            continue
        if line.startswith("M83"):
            relative_e = True
        elif line.startswith("M82"):
            relative_e = False
        if not MOVE.match(line):
            continue
        code = line.split(";", 1)[0]
        vals = {k: float(v) for k, v in AXIS.findall(code)}
        nx, ny, nz = vals.get("X", x), vals.get("Y", y), vals.get("Z", z)
        e = vals.get("E", 0.0)
        if e > 0 and relative_e and (nx != x or ny != y) and feature not in ("Custom", ""):
            segs.append((x, y, nx, ny, nz))
        x, y, z = nx, ny, nz
    return segs


def colour(t):
    # blue -> cyan -> green -> yellow -> red
    stops = [(0, (40, 90, 255)), (0.25, (0, 200, 230)), (0.5, (40, 200, 80)), (0.75, (250, 210, 40)), (1, (240, 70, 50))]
    for (a, ca), (b, cb) in zip(stops, stops[1:]):
        if t <= b:
            f = (t - a) / (b - a or 1)
            return tuple(int(ca[i] + (cb[i] - ca[i]) * f) for i in range(3))
    return stops[-1][1]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("threemf")
    ap.add_argument("out")
    ap.add_argument("--plate", type=int, default=1)
    ap.add_argument("--view", choices=["iso", "top"], default="iso")
    ap.add_argument("--bed", type=float, default=256.0)
    ap.add_argument("--size", type=int, default=1000)
    ap.add_argument("--fit", action="store_true", help="zoom to the printed parts instead of the whole bed")
    a = ap.parse_args()

    with zipfile.ZipFile(a.threemf) as zf:
        name = f"Metadata/plate_{a.plate}.gcode"
        if name not in zf.namelist():
            print(json.dumps({"ok": False, "error": f"{name} not found: slice the plate first"}))
            return 1
        gcode = zf.read(name).decode("utf-8", "replace")
    segs = parse(gcode)
    if not segs:
        print(json.dumps({"ok": False, "error": "no extrusion moves found"}))
        return 1
    zmax = max(s[4] for s in segs) or 1.0
    xs = [v for s in segs for v in (s[0], s[2])]
    ys = [v for s in segs for v in (s[1], s[3])]

    W = H = a.size
    img = Image.new("RGB", (W, H), (24, 26, 30))
    d = ImageDraw.Draw(img, "RGBA")
    bed = a.bed

    # region to frame: the whole bed, or the parts plus a margin
    if a.fit:
        m = 6.0
        gx0, gx1 = max(0.0, min(xs) - m), min(bed, max(xs) + m)
        gy0, gy1 = max(0.0, min(ys) - m), min(bed, max(ys) + m)
    else:
        gx0, gy0, gx1, gy1 = 0.0, 0.0, bed, bed
    ca, sa = math.cos(math.radians(30)), math.sin(math.radians(30))

    def raw(x, y, z):
        if a.view == "top":
            return (x, -y)
        return ((x - y) * ca, -((x + y) * sa + z))

    corners = [raw(x, y, z) for x in (gx0, gx1) for y in (gy0, gy1) for z in (0.0, zmax if a.view == "iso" else 0.0)]
    u0, u1 = min(c[0] for c in corners), max(c[0] for c in corners)
    v0, v1 = min(c[1] for c in corners), max(c[1] for c in corners)
    scale = min((W - 80) / (u1 - u0 or 1), (H - 110) / (v1 - v0 or 1))
    ou = W / 2 - scale * (u0 + u1) / 2
    ov = (H + 50) / 2 - scale * (v0 + v1) / 2

    def P(x, y, z):
        u, v = raw(x, y, z)
        return (ou + u * scale, ov + v * scale)

    # bed outline and grid (10 mm when zoomed in, 32 mm for the whole bed)
    step = 10 if a.fit else 32
    gx = [g for g in range(0, int(bed) + 1, step) if gx0 <= g <= gx1]
    gy = [g for g in range(0, int(bed) + 1, step) if gy0 <= g <= gy1]
    for g in gx:
        d.line([P(g, gy0, 0), P(g, gy1, 0)], fill=(70, 74, 82, 255), width=1)
    for g in gy:
        d.line([P(gx0, g, 0), P(gx1, g, 0)], fill=(70, 74, 82, 255), width=1)
    d.line([P(gx0, gy0, 0), P(gx1, gy0, 0), P(gx1, gy1, 0), P(gx0, gy1, 0), P(gx0, gy0, 0)], fill=(140, 145, 155, 255), width=2)

    # draw low to high so upper layers sit on top
    segs.sort(key=lambda s: s[4])
    step = max(1, len(segs) // 400000)
    for s in segs[::step]:
        col = colour(s[4] / zmax)
        d.line([P(s[0], s[1], s[4]), P(s[2], s[3], s[4])], fill=col + (255,), width=1)

    layers = len({round(s[4], 3) for s in segs})
    length = sum(math.hypot(s[2] - s[0], s[3] - s[1]) for s in segs)
    # height legend
    for i in range(200):
        d.line([(W - 40, H - 40 - i), (W - 24, H - 40 - i)], fill=colour(i / 199) + (255,))
    d.text((W - 70, H - 252), f"{zmax:.0f} mm", fill=(200, 200, 200))
    d.text((W - 60, H - 36), "0 mm", fill=(200, 200, 200))
    d.text((16, 14), f"plate {a.plate}  {a.view}  {layers} layers  height {zmax:.2f} mm", fill=(230, 230, 230))
    d.text((16, 30), f"footprint X {min(xs):.1f}-{max(xs):.1f}  Y {min(ys):.1f}-{max(ys):.1f} mm (bed {bed:.0f} mm)", fill=(180, 180, 180))
    if a.fit:  # trim empty border, keep the header text
        from PIL import ImageChops
        bg = Image.new("RGB", img.size, (24, 26, 30))
        box = ImageChops.difference(img.crop((0, 50, W, H)), bg.crop((0, 50, W, H))).getbbox()
        if box:
            x0, y0, x1, y1 = box
            pad = 20
            img = img.crop((max(0, x0 - pad), 0, min(W, x1 + pad), min(H, y1 + 50 + pad)))
    img.save(a.out)
    print(json.dumps({"ok": True, "out": a.out, "layers": layers, "height_mm": round(zmax, 2),
                      "extrusion_path_m": round(length / 1000, 1),
                      "bounds_mm": [round(min(xs), 1), round(min(ys), 1), round(max(xs), 1), round(max(ys), 1)]}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
