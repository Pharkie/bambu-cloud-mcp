#!/usr/bin/env python3
"""Printability check for a model: overhangs that need support, bed contact, size, best orientation.

usage: analyze_model.py MODEL.(stl|3mf) OUT.png [--threshold 45] [--orientations]
       analyze_model.py SLICED.3mf OUT.png --sliced     (also reads support/bridge/overhang toolpaths)

A downward-facing surface is an overhang when it is flatter than --threshold degrees from horizontal
(Bambu Studio's default support threshold is 30 deg; 45 deg is the usual rule of thumb), unless it
sits on the bed. Prints a JSON report and writes an isometric render with overhangs in colour:
red = nearly flat ceiling/bridge, orange = steep overhang, yellow = borderline.
Pillow, with optional Shapely 2 for touching horizontal faces.
"""
import argparse, json, math, re, struct, sys, zipfile
import xml.etree.ElementTree as ET

from PIL import Image, ImageDraw

sys.path.insert(0, __import__("os").path.dirname(__import__("os").path.abspath(__file__)))
import brand  # noqa: E402

try:
    from shapely import polygons, union_all, difference, area
except ImportError:
    polygons = None


# ------------------------------------------------------------------ loading
def load_stl(data):
    if data[:5].lower() == b"solid" and b"facet" in data[:1000]:
        tris, v = [], []
        for m in re.finditer(rb"vertex\s+(\S+)\s+(\S+)\s+(\S+)", data):
            v.append(tuple(float(x) for x in m.groups()))
            if len(v) == 3:
                tris.append(tuple(v)); v = []
        return tris
    n = struct.unpack("<I", data[80:84])[0]
    tris = []
    for i in range(n):
        o = 84 + i * 50 + 12
        f = struct.unpack("<9f", data[o:o + 36])
        tris.append(((f[0], f[1], f[2]), (f[3], f[4], f[5]), (f[6], f[7], f[8])))
    return tris


def mat(t):
    if not t:
        return None
    v = [float(x) for x in t.split()]
    return v  # 3MF row-vector 3x4: m00 m01 m02 m10 m11 m12 m20 m21 m22 m30 m31 m32


def apply(m, p):
    if not m:
        return p
    x, y, z = p
    return (x * m[0] + y * m[3] + z * m[6] + m[9], x * m[1] + y * m[4] + z * m[7] + m[10], x * m[2] + y * m[5] + z * m[8] + m[11])


def mul(a, b):  # a then b
    if not a:
        return b
    if not b:
        return a
    r = []
    for row in range(3):
        for col in range(3):
            r.append(sum(a[row * 3 + k] * b[k * 3 + col] for k in range(3)))
    for col in range(3):
        r.append(sum(a[9 + k] * b[k * 3 + col] for k in range(3)) + b[9 + col])
    return r


def load_3mf(path):
    ns = {"m": "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"}
    zf = zipfile.ZipFile(path)
    models = {}
    for n in zf.namelist():
        if n.endswith(".model"):
            models["/" + n] = ET.fromstring(zf.read(n))
    root = models.get("/3D/3dmodel.model")
    objects = {}
    for fname, x in models.items():
        for o in x.iter(f"{{{ns['m']}}}object"):
            objects[(fname, o.get("id"))] = o

    def tris_of(fname, oid, m, depth=0):
        o = objects.get((fname, oid))
        out = []
        if o is None or depth > 10:
            return out
        mesh = o.find("m:mesh", ns)
        if mesh is not None:
            vs = [(float(v.get("x")), float(v.get("y")), float(v.get("z"))) for v in mesh.find("m:vertices", ns)]
            vs = [apply(m, p) for p in vs]
            for t in mesh.find("m:triangles", ns):
                out.append((vs[int(t.get("v1"))], vs[int(t.get("v2"))], vs[int(t.get("v3"))]))
        comps = o.find("m:components", ns)
        if comps is not None:
            for c in comps:
                p = c.get("{http://schemas.microsoft.com/3dmanufacturing/production/2015/06}path") or fname
                out += tris_of(p if p.startswith("/") else "/" + p, c.get("objectid"), mul(mat(c.get("transform")), m), depth + 1)
        return out

    tris = []
    for item in root.find("m:build", ns):
        tris += tris_of("/3D/3dmodel.model", item.get("objectid"), mat(item.get("transform")))
    return tris


def sliced_features(path, plate=1):
    try:
        g = zipfile.ZipFile(path).read(f"Metadata/plate_{plate}.gcode").decode("utf-8", "replace")
    except KeyError:
        return None
    feats, cur, x, y = {}, None, 0.0, 0.0
    for line in g.splitlines():
        if line.startswith("; FEATURE:"):
            cur = line[10:].strip(); continue
        if line.startswith(("G1 ", "G0 ")):
            vals = dict(re.findall(r"([XYE])(-?\d*\.?\d+)", line.split(";")[0]))
            nx, ny = float(vals.get("X", x)), float(vals.get("Y", y))
            if cur and float(vals.get("E", 0)) > 0:
                feats[cur] = feats.get(cur, 0.0) + math.hypot(nx - x, ny - y)
            x, y = nx, ny
    return {k: round(v / 1000, 2) for k, v in sorted(feats.items(), key=lambda kv: -kv[1])}


# ------------------------------------------------------------------ geometry
def normal_area(t):
    (ax, ay, az), (bx, by, bz), (cx, cy, cz) = t
    ux, uy, uz = bx - ax, by - ay, bz - az
    vx, vy, vz = cx - ax, cy - ay, cz - az
    nx, ny, nz = uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx
    l = math.sqrt(nx * nx + ny * ny + nz * nz)
    if l == 0:
        return (0, 0, 0), 0.0
    return (nx / l, ny / l, nz / l), l / 2


def rotate(tris, which):
    R = {
        "as-is": lambda p: p,
        "on back (x+90)": lambda p: (p[0], -p[2], p[1]),
        "on front (x-90)": lambda p: (p[0], p[2], -p[1]),
        "on side (y+90)": lambda p: (p[2], p[1], -p[0]),
        "other side (y-90)": lambda p: (-p[2], p[1], p[0]),
        "upside down (x180)": lambda p: (p[0], -p[1], -p[2]),
    }[which]
    return [tuple(R(p) for p in t) for t in tris]


def exposed_areas(tris, zmin):
    """Subtract horizontal contact patches even when the two meshes use different triangles."""
    if polygons is None:
        return {}
    planes = {}
    for i, t in enumerate(tris):
        z = t[0][2]
        if z < zmin + 0.2 or any(abs(p[2] - z) > 1e-7 for p in t):
            continue
        nz = normal_area(t)[0][2]
        if abs(nz) > 0.99999999:
            planes.setdefault(round(z, 6), ([], []))[int(nz > 0)].append(i)

    def faces(indices):
        return polygons([[p[:2] for p in tris[i]] for i in indices])

    result = {}
    for down, up in planes.values():
        if down and up:
            support = union_all(faces(up))
            remaining = area(difference(faces(down), support))
            result.update(zip(down, map(float, remaining)))
    return result


def analyse(tris, threshold):
    zmin = min(p[2] for t in tris for p in t)
    exposed = exposed_areas(tris, zmin)
    bands = {"flat (<15 deg)": 0.0, "15-30 deg": 0.0, f"30-{threshold:g} deg": 0.0}
    over, bed, total = [], 0.0, 0.0
    zs = []
    for i, t in enumerate(tris):
        (nx, ny, nz), a = normal_area(t)
        total += a
        if nz >= -1e-6:
            continue
        slope = math.degrees(math.acos(min(1.0, abs(nz))))  # 0 = horizontal face, 90 = vertical wall
        if max(p[2] for p in t) - zmin < 0.2 and slope < 5:
            bed += a
            continue
        if slope < threshold:
            if i in exposed:
                a = exposed[i]
                if a <= 1e-10:
                    continue
            over.append((i, slope))
            if slope < 15:
                bands["flat (<15 deg)"] += a
            elif slope < 30:
                bands["15-30 deg"] += a
            else:
                bands[f"30-{threshold:g} deg"] += a
            zs.append(sum(p[2] for p in t) / 3 - zmin)
    xs = [p[0] for t in tris for p in t]; ys = [p[1] for t in tris for p in t]; zz = [p[2] for t in tris for p in t]
    oa = sum(bands.values())
    return {
        "horizontal_contact_check": "enabled" if polygons is not None else "unavailable (install Shapely 2)",
        "triangles": len(tris),
        "size_mm": [round(max(xs) - min(xs), 1), round(max(ys) - min(ys), 1), round(max(zz) - min(zz), 1)],
        "surface_cm2": round(total / 100, 1),
        "bed_contact_cm2": round(bed / 100, 1),
        "overhang_cm2": round(oa / 100, 2),
        "overhang_pct_of_surface": round(100 * oa / total, 1) if total else 0,
        "overhang_bands_cm2": {k: round(v / 100, 2) for k, v in bands.items()},
        "overhang_heights_mm": [round(min(zs), 1), round(max(zs), 1)] if zs else None,
        "note": "flat (<15 deg) areas are usually bridged by the slicer; steeper bands are where support or a better orientation helps",
    }, {i: s for i, s in over}


# ------------------------------------------------------------------ render
SS = 2  # supersample, then downscale: Pillow polygons are not anti-aliased


def render_panel(tris, over, W, H):
    """Transparent isometric render of the mesh, overhang faces in the brand's warm bands."""
    ca, sa = math.cos(math.radians(30)), math.sin(math.radians(30))
    pts = [p for t in tris for p in t]
    cx = (max(p[0] for p in pts) + min(p[0] for p in pts)) / 2
    cy = (max(p[1] for p in pts) + min(p[1] for p in pts)) / 2
    z0 = min(p[2] for p in pts)

    def proj(p):
        x, y, z = p[0] - cx, p[1] - cy, p[2] - z0
        return ((x - y) * ca, -((x + y) * sa + z))  # screen y grows downward: higher z = higher up

    W, H = W * SS, H * SS
    pp = [proj(p) for p in pts]
    minu, maxu = min(u for u, _ in pp), max(u for u, _ in pp)
    minv, maxv = min(v for _, v in pp), max(v for _, v in pp)
    s = 0.94 * min(W / (maxu - minu or 1), H / (maxv - minv or 1))
    ou, ov = W / 2 - s * (minu + maxu) / 2, H / 2 - s * (minv + maxv) / 2
    # this projection puts large x+y at the top of the image, so the camera looks from (-1,-1,+1)
    view = (-0.577, -0.577, 0.577)
    light = (-0.30, -0.72, 0.62)
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    # painter's algorithm: draw from far to near along the view direction
    order = sorted(range(len(tris)), key=lambda i: sum(-p[0] - p[1] + p[2] for p in tris[i]))
    for i in order:
        t = tris[i]
        (nx, ny, nz), a = normal_area(t)
        if a == 0:
            continue
        if nx * view[0] + ny * view[1] + nz * view[2] <= 0:
            continue  # back-facing
        shade = 0.38 + 0.62 * max(0.0, nx * light[0] + ny * light[1] + nz * light[2])
        if i in over:
            sl = over[i]
            base = brand.OVER_FLAT if sl < 15 else brand.OVER_MID if sl < 30 else brand.OVER_STEEP
        else:
            base = brand.SILVER
        col = tuple(int(c * shade) for c in base) + (255,)
        d.polygon([(ou + s * u, ov + s * v) for u, v in (proj(p) for p in t)], fill=col)
    return img.resize((W // SS, H // SS), Image.LANCZOS)


def render(tris, over, out, threshold, title, meta, bands=None):
    W, H = 1600, 940
    pad, gap, top = 32, 24, 166
    pw, ph = (W - 2 * pad - gap) // 2, H - top - 100
    img = brand.background(W, H)
    brand.header(img, "Analyze model", title, meta, x=pad, y=28, scale=1.12)
    d = ImageDraw.Draw(img)
    # second panel from below: rotate 180 deg about X so downward faces turn towards the camera
    flipped = [tuple((p[0], -p[1], -p[2]) for p in t) for t in tris]
    for k, (mesh, label) in enumerate([(tris, "From above"), (flipped, "From below, overhangs facing you")]):
        x = pad + k * (pw + gap)
        d.rounded_rectangle([x, top, x + pw, top + ph], radius=14, fill=brand.CARD, outline=brand.CARD_EDGE)
        panel = render_panel(mesh, over, pw - 32, ph - 64)
        img.paste(panel, (x + 16, top + 12), panel)
        brand.caption(img, x + 22, top + ph - 22, label, scale=1.1, anchor="ls")
    b = list((bands or {}).values()) + [None] * 3
    area = lambda v: f"  ·  {v:g} cm²" if v is not None else ""
    x = pad
    for colour, label in [(brand.OVER_FLAT, f"Ceilings and bridges, under 15°{area(b[0])}"),
                          (brand.OVER_MID, f"15–30°{area(b[1])}"), (brand.OVER_STEEP, f"30–{threshold:g}°{area(b[2])}")]:
        x = brand.pill(img, x, H - 68, colour, label, scale=1.1) + 6
    brand.rounded(img, 20).save(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("model")
    ap.add_argument("out")
    ap.add_argument("--threshold", type=float, default=45.0)
    ap.add_argument("--orientations", action="store_true", help="also score the 6 axis-aligned orientations")
    ap.add_argument("--sliced", action="store_true", help="model is a sliced 3MF: also report toolpath features")
    a = ap.parse_args()

    data = open(a.model, "rb").read()
    tris = load_3mf(a.model) if a.model.lower().endswith(".3mf") else load_stl(data)
    if not tris:
        print(json.dumps({"ok": False, "error": "no triangles found"}))
        return 1
    rep, over = analyse(tris, a.threshold)
    rep = {"ok": True, "threshold_deg": a.threshold, **rep}
    if a.orientations:
        scores = []
        for name in ["as-is", "on back (x+90)", "on front (x-90)", "on side (y+90)", "other side (y-90)", "upside down (x180)"]:
            r, _ = analyse(rotate(tris, name), a.threshold)
            scores.append({"orientation": name, "overhang_cm2": r["overhang_cm2"], "bed_contact_cm2": r["bed_contact_cm2"], "height_mm": r["size_mm"][2]})
        scores.sort(key=lambda s: (s["overhang_cm2"], -s["bed_contact_cm2"]))
        rep["orientations"] = scores
    if a.sliced:
        rep["toolpath_m"] = sliced_features(a.model)
    best = rep["orientations"][0]["orientation"] if rep.get("orientations") else None
    meta = f"{rep['size_mm'][0]} × {rep['size_mm'][1]} × {rep['size_mm'][2]} mm  ·  {rep['overhang_pct_of_surface']}% of the surface"
    render(tris, over, a.out, a.threshold, f"{rep['overhang_cm2']} cm² of overhang",
           meta + (f"  ·  best orientation: {best}" if best else ""), rep.get("overhang_bands_cm2"))
    rep["image"] = a.out
    print(json.dumps(rep))
    return 0


if __name__ == "__main__":
    sys.exit(main())
