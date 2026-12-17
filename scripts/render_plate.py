#!/usr/bin/env python3
"""Render the toolpaths of a sliced Bambu .3mf plate to a PNG (isometric or top view).

usage: render_plate.py SLICED.3mf OUT.png [--plate 1] [--view iso|top] [--bed 256]

Reads Metadata/plate_N.gcode from the 3MF, draws every extrusion move coloured by height on a
bed grid, and prints a JSON summary (layers, height, extrusion length, bounds). Needs only Pillow.
"""
import argparse, json, math, os, re, sys, zipfile

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import brand  # noqa: E402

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
    return brand.ramp(t)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("threemf")
    ap.add_argument("out")
    ap.add_argument("--plate", type=int, default=1)
    ap.add_argument("--view", choices=["iso", "top"], default="iso")
    ap.add_argument("--bed", type=float, default=256.0)
    ap.add_argument("--size", type=int, default=1000)
    ap.add_argument("--fit", action="store_true", help="zoom to the printed parts instead of the whole bed")
    ap.add_argument("--title", help="headline, e.g. the model name")
    ap.add_argument("--meta", help="extra detail line, e.g. print time and filament")
    ap.add_argument("--canvas-width", type=int, default=0, help="minimum output width (wide layouts, e.g. READMEs)")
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

    SS = 2  # supersample: Pillow lines are not anti-aliased
    W = H = a.size * SS
    HEAD = 150  # header band
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))  # geometry only, so --fit can crop to it
    d = ImageDraw.Draw(layer, "RGBA")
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
    scale = min((W - 160 * SS) / (u1 - u0 or 1), (H - 80 * SS) / (v1 - v0 or 1))
    ou = W / 2 - scale * (u0 + u1) / 2
    ov = H / 2 - scale * (v0 + v1) / 2

    def P(x, y, z):
        u, v = raw(x, y, z)
        return (ou + u * scale, ov + v * scale)

    # bed outline and grid (10 mm when zoomed in, 32 mm for the whole bed)
    step = 10 if a.fit else 32
    gx = [g for g in range(0, int(bed) + 1, step) if gx0 <= g <= gx1]
    gy = [g for g in range(0, int(bed) + 1, step) if gy0 <= g <= gy1]
    for g in gx:
        d.line([P(g, gy0, 0), P(g, gy1, 0)], fill=brand.GRID + (70,), width=SS)
    for g in gy:
        d.line([P(gx0, g, 0), P(gx1, g, 0)], fill=brand.GRID + (70,), width=SS)
    d.line([P(gx0, gy0, 0), P(gx1, gy0, 0), P(gx1, gy1, 0), P(gx0, gy1, 0), P(gx0, gy0, 0)], fill=brand.MINT + (160,), width=2 * SS)

    # draw low to high so upper layers sit on top
    segs.sort(key=lambda s: s[4])
    step = max(1, len(segs) // 400000)
    for s in segs[::step]:
        col = colour(s[4] / zmax)
        d.line([P(s[0], s[1], s[4]), P(s[2], s[3], s[4])], fill=col + (255,), width=SS)

    layers = len({round(s[4], 3) for s in segs})
    length = sum(math.hypot(s[2] - s[0], s[3] - s[1]) for s in segs)

    if a.fit:  # crop the geometry to the parts
        box = layer.getbbox()
        if box:
            x0, y0, x1, y1 = box
            layer = layer.crop((max(0, x0 - 24 * SS), max(0, y0 - 24 * SS), min(W, x1 + 24 * SS), min(H, y1 + 24 * SS)))
    layer = layer.resize((layer.width // SS, layer.height // SS), Image.LANCZOS)
    LEG = 130  # height legend column, right next to the model
    cw = max(layer.width + LEG + 64, 760, a.canvas_width)
    ch = HEAD + max(layer.height, 360) + 36
    img = brand.background(cw, ch)
    mx = (cw - LEG - layer.width) // 2
    img.paste(layer, (mx, HEAD + (ch - HEAD - 36 - layer.height) // 2), layer)
    title = a.title or f"Plate {a.plate}"
    meta = a.meta or f"{layers} layers  ·  {zmax:.1f} mm tall  ·  {a.view} view"
    brand.header(img, "Plate preview", title, meta, x=32, y=28, scale=1.0)
    gd = ImageDraw.Draw(img)
    # height legend: titled, rounded ramp with ticks, aligned to the model area
    lx = mx + layer.width + 36
    ly0, ly1 = HEAD + 44, ch - 60
    gd.text((lx, ly0 - 22), "HEIGHT", font=brand.font("mono", 13), fill=brand.MINT_TEXT)
    ramp_img = Image.new("RGB", (14, ly1 - ly0))
    rd = ImageDraw.Draw(ramp_img)
    for i in range(ly1 - ly0):
        rd.line([(0, i), (14, i)], fill=colour(1 - i / max(1, ly1 - ly0 - 1)))
    mask = Image.new("L", ramp_img.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, 13, ramp_img.height - 1], radius=7, fill=255)
    img.paste(ramp_img, (lx, ly0), mask)
    f = brand.font("sans", 14)
    for k in range(5):
        y = ly0 + (ly1 - ly0) * k / 4
        gd.line([(lx + 18, y), (lx + 24, y)], fill=brand.DIM, width=1)
        gd.text((lx + 30, y), f"{zmax * (1 - k / 4):.0f} mm", font=f, fill=brand.MUTED, anchor="lm")
    brand.rounded(img, 20).save(a.out)
    print(json.dumps({"ok": True, "out": a.out, "layers": layers, "height_mm": round(zmax, 2),
                      "extrusion_path_m": round(length / 1000, 1),
                      "bounds_mm": [round(min(xs), 1), round(min(ys), 1), round(max(xs), 1), round(max(ys), 1)]}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
