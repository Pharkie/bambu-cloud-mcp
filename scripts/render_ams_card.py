#!/usr/bin/env python3
"""Render docs/ams.png: real get_status AMS readout and a preflight tray check from the author's X1."""
import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
import brand as B
from PIL import Image, ImageDraw

SS = 2
W, H = 1500 * SS, 640 * SS
img = B.background(W, H)
y = B.header(img, "get_status · preflight_print", "Every AMS tray, checked against the slice",
             "Real readout from an X1 with one AMS in cloud mode · up to four units and 16 trays (A1 to D4)", scale=SS * 1.0)
d = ImageDraw.Draw(img)
top = y + 16 * SS
gap = 24 * SS
cw = (W - 2 * 28 * SS - gap) // 2
ch = H - top - 76 * SS

def card(x, title, sub):
    d.rounded_rectangle([x, top, x + cw, top + ch], radius=16 * SS, fill=B.PANEL, outline=B.PANEL_EDGE, width=SS)
    d.text((x + 26 * SS, top + 22 * SS), title, font=B.font("bold", 22 * SS), fill=B.TEXT)
    d.text((x + 26 * SS, top + 56 * SS), sub, font=B.font("sans", 16 * SS), fill=B.DIM)
    return top + 96 * SS

def tray_row(x, yy, label, colour, text, hexs, note=None, warn=False):
    d.rounded_rectangle([x + 22 * SS, yy, x + cw - 22 * SS, yy + 54 * SS], radius=12 * SS, fill=B.CARD, outline=B.CARD_EDGE, width=SS)
    d.rounded_rectangle([x + 36 * SS, yy + 12 * SS, x + 82 * SS, yy + 42 * SS], radius=8 * SS, fill=(37, 67, 86))
    d.text((x + 59 * SS, yy + 27 * SS), label, font=B.font("bold", 16 * SS), fill=B.MINT_TEXT, anchor="mm")
    r = 13 * SS; cx, cy = x + 112 * SS, yy + 27 * SS
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=colour, outline=(120, 135, 150), width=SS)
    d.ellipse([cx - 4 * SS, cy - 4 * SS, cx + 4 * SS, cy + 4 * SS], fill=B.PANEL)
    d.text((x + 140 * SS, cy), text, font=B.font("sans", 19 * SS), fill=B.TEXT, anchor="lm")
    d.text((x + cw - 40 * SS, cy), hexs, font=B.font("mono", 16 * SS), fill=B.AMBER if warn else B.MUTED, anchor="rm")
    return yy + 64 * SS

# left: get_status
x1 = 28 * SS
yy = card(x1, "AMS 1", "32.5 °C · humidity 49%")
for lab, col, txt, hx in [("A1", "#161616", "ABS", "#161616"), ("A2", "#FFFFFF", "ABS", "#FFFFFF"),
                          ("A3", "#F95D73", "PETG", "#F95D73"), ("A4", "#FCECD6", "PLA", "#FCECD6")]:
    yy = tray_row(x1, yy, lab, col, txt, hx)
yy = tray_row(x1, yy + 6 * SS, "Ext", "#161616", "External spool · ABS", "#161616")

# right: preflight_print
x2 = x1 + cw + gap
yy = card(x2, "Plate 1 needs 1 filament", "1.88 g · project filament 1 · ABS · #00AE42 in the slice")
yy = tray_row(x2, yy, "A1", "#161616", "Filament 1 → tray A1 · ABS", "#161616", warn=True)
f = B.font("sans", 18 * SS)
lines = [(B.AMBER, "Colour differs from the slice. Check the spool before sending."),
         (B.MUTED, "Nothing uploaded or started yet."),
         (B.MINT_TEXT, "A preview_id for these exact trays, usable once within 10 minutes."),
         (B.MUTED, "Several colours map each filament to a tray, e.g. 2 → C2 and 5 → A4.")]
yy += 14 * SS
for col, t in lines:
    d.ellipse([x2 + 30 * SS, yy + 8 * SS, x2 + 40 * SS, yy + 18 * SS], fill=col)
    d.text((x2 + 54 * SS, yy + 13 * SS), B.fit(d, t, f, cw - 80 * SS), font=f, fill=B.TEXT if col != B.MUTED else B.MUTED, anchor="lm")
    yy += 42 * SS

px = 28 * SS
for col, lab in [(B.MINT, "Every unit: A, B, C, D and AMS HT"), (B.AMBER, "Material and colour checked"), ((198, 214, 233), "Remaining % on RFID spools, drying status")]:
    px = B.pill(img, px, H - 56 * SS, col, lab, scale=SS)

out = img.resize((W // SS, H // SS), Image.Resampling.LANCZOS)
B.rounded(out, 18).save(sys.argv[1] if len(sys.argv) > 1 else "docs/ams.png", optimize=True)
