"""Shared look for every image the MCP renders: the palette and type of docs/brand/hero.svg.

Pure Pillow. Fonts fall back from DejaVu/Fira/Helvetica-class system fonts to Pillow's bundled
scalable font, so renders stay legible on any machine.
"""
import os
from PIL import Image, ImageDraw, ImageFont

# palette (docs/brand/hero.svg, docs/bed-inspection.svg)
BG_TOP = (16, 28, 43)        # #101c2b
BG_BOTTOM = (23, 46, 64)     # #172e40
PANEL = (20, 28, 39)         # #141c27
PANEL_EDGE = (52, 70, 91)    # #34465b
CARD = (32, 45, 60)          # #202d3c
CARD_EDGE = (64, 86, 112)    # #405670
MINT = (108, 235, 212)       # #6cebd4
MINT_TEXT = (131, 233, 214)  # #83e9d6
AMBER = (244, 174, 120)      # #f4ae78
TEXT = (245, 250, 252)       # #f5fafc
MUTED = (198, 214, 233)      # #c6d6e9
DIM = (139, 160, 184)        # #8ba0b8
GRID = (135, 201, 191)       # #87c9bf, used at low opacity
SILVER = (198, 205, 209)     # #c6cdd1

# overhang bands: warm, readable on navy, ordered by severity
OVER_FLAT = (242, 104, 95)    # <15 deg, coral
OVER_MID = AMBER              # 15-30 deg
OVER_STEEP = (246, 215, 122)  # 30-45 deg, pale gold

_SANS = ["DejaVuSans.ttf", "FiraSans-Regular.ttf", "Arial.ttf", "Helvetica.ttc", "LiberationSans-Regular.ttf"]
_BOLD = ["DejaVuSans-Bold.ttf", "FiraSans-Bold.ttf", "Arial Bold.ttf", "Helvetica.ttc", "LiberationSans-Bold.ttf"]
_MONO = ["DejaVuSansMono.ttf", "FiraMono-Regular.ttf", "Menlo.ttc", "Courier New.ttf", "LiberationMono-Regular.ttf"]
_DIRS = ["/usr/share/fonts", "/usr/local/share/fonts", os.path.expanduser("~/.fonts"),
         os.path.expanduser("~/.local/share/fonts"), "/Library/Fonts", "/System/Library/Fonts",
         "/System/Library/Fonts/Supplemental", "C:/Windows/Fonts"]
_cache = {}


def _find(names):
    for d in _DIRS:
        if not os.path.isdir(d):
            continue
        for root, _, files in os.walk(d):
            for n in names:
                if n in files:
                    return os.path.join(root, n)
    return None


def font(kind, size):
    """kind: sans | bold | mono"""
    key = (kind, size)
    if key not in _cache:
        path = _find({"sans": _SANS, "bold": _BOLD, "mono": _MONO}[kind])
        try:
            _cache[key] = ImageFont.truetype(path, size) if path else ImageFont.load_default(size)
        except Exception:
            _cache[key] = ImageFont.load_default()
    return _cache[key]


def background(w, h):
    """Navy diagonal gradient with the hero's faint grid."""
    img = Image.new("RGB", (w, h), BG_TOP)
    px = img.load()
    assert px is not None
    for y in range(h):
        for x in range(0, w, 4):
            t = min(1.0, (x / w + y / h) / 2)
            c = tuple(int(a + (b - a) * t) for a, b in zip(BG_TOP, BG_BOTTOM))
            for k in range(x, min(x + 4, w)):
                px[k, y] = c
    over = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(over)
    step = max(24, w // 40)
    for x in range(0, w, step):
        d.line([(x, 0), (x, h)], fill=GRID + (18,))
    for y in range(0, h, step):
        d.line([(0, y), (w, y)], fill=GRID + (18,))
    return Image.alpha_composite(img.convert("RGBA"), over).convert("RGB")


def fit(d, text, f, max_w):
    """Trim text with an ellipsis so it never runs off the canvas."""
    if d.textlength(text, font=f) <= max_w:
        return text
    while text and d.textlength(text + "…", font=f) > max_w:
        text = text[:-1]
    return text.rstrip(" ·") + "…"


def header(img, kicker, title, meta=None, x=None, y=None, scale=1.0):
    """Mint tracked mono kicker, white bold title, muted meta line. Returns the y below it."""
    d = ImageDraw.Draw(img)
    w = img.width
    x = int(28 * scale) if x is None else x
    y = int(24 * scale) if y is None else y
    kf, tf, mf = font("mono", int(16 * scale)), font("bold", int(32 * scale)), font("sans", int(18 * scale))
    spaced = " ".join(kicker.upper()) if len(kicker) < 28 else kicker.upper()
    d.text((x, y), fit(d, spaced, kf, w - 2 * x), font=kf, fill=MINT_TEXT)
    y += int(30 * scale)
    d.text((x, y), fit(d, title, tf, w - 2 * x), font=tf, fill=TEXT)
    y += int(50 * scale)
    if meta:
        d.text((x, y), fit(d, meta, mf, w - 2 * x), font=mf, fill=MUTED)
        y += int(28 * scale)
    return y


def pill(img, x, y, colour, label, scale=1.0):
    """Legend chip: colour dot + label on a card-coloured pill. Returns the x after it."""
    d = ImageDraw.Draw(img)
    f = font("sans", int(15 * scale))
    pad, dot = int(12 * scale), int(10 * scale)
    tw = d.textlength(label, font=f)
    h = int(30 * scale)
    d.rounded_rectangle([x, y, x + pad * 2 + dot + int(8 * scale) + tw, y + h], radius=h // 2, fill=CARD, outline=CARD_EDGE)
    cy = y + h // 2
    d.ellipse([x + pad, cy - dot // 2, x + pad + dot, cy + dot // 2], fill=colour)
    d.text((x + pad + dot + int(8 * scale), cy), label, font=f, fill=TEXT, anchor="lm")
    return int(x + pad * 2 + dot + int(8 * scale) + tw + int(10 * scale))


def caption(img, x, y, text, scale=1.0, anchor="la"):
    d = ImageDraw.Draw(img)
    d.text((x, y), text, font=font("sans", int(15 * scale)), fill=MUTED, anchor=anchor)


def rounded(img, radius):
    """Round the outer corners (transparent) so the image matches the card style in READMEs."""
    mask = Image.new("L", img.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, img.width - 1, img.height - 1], radius=radius, fill=255)
    out = img.convert("RGBA")
    out.putalpha(mask)
    return out


def ramp(t):
    """Sequential height ramp in brand colours: deep teal -> mint -> pale gold -> amber."""
    stops = [(0.0, (40, 104, 138)), (0.35, (58, 176, 178)), (0.6, MINT), (0.82, OVER_STEEP), (1.0, AMBER)]
    t = max(0.0, min(1.0, t))
    for (t0, c0), (t1, c1) in zip(stops, stops[1:]):
        if t <= t1:
            k = (t - t0) / (t1 - t0) if t1 > t0 else 0
            return tuple(int(a + (b - a) * k) for a, b in zip(c0, c1))
    return stops[-1][1]
