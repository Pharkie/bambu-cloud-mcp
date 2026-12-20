#!/usr/bin/env python3
"""Export Bambu Studio presets as complete JSON files for the slicer command line.

Bambu Studio user presets only store the settings you changed and point at a parent with
`inherits`. The CLI needs full files, so this walks the inheritance chain (user presets first,
then Bambu's system presets) and writes machine.json, process.json and filament.json.

usage:
  export-presets.py --machine "Bambu Lab X1 0.4 nozzle" \
                    --process "0.20mm Standard @BBL X1C" \
                    --filament "Bambu PLA Basic @BBL X1C" [--out ~/.bambu-mcp/presets]
  export-presets.py --list            # show available preset names
"""
import argparse, glob, json, os, re, sys

_FLATPAK = os.path.expanduser("~/.var/app/com.bambulab.BambuStudio/config/BambuStudio")
# Match resolveStudio for macOS, Windows, explicit overrides and Linux installations.
STUDIO = os.environ.get("BAMBU_STUDIO_CONFIG") or (
    os.path.expanduser("~/Library/Application Support/BambuStudio") if sys.platform == "darwin"
    else os.path.join(os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming"),
                      "BambuStudio") if sys.platform == "win32"
    else _FLATPAK if os.path.isdir(_FLATPAK) and not os.environ.get("BAMBU_STUDIO_BIN")
    else os.path.expanduser("~/.config/BambuStudio"))


def roots(kind):
    users = sorted(glob.glob(os.path.join(STUDIO, "user", "*", kind)))
    return users + [os.path.join(STUDIO, "system", "BBL", kind)]


def all_presets(kind):
    for root in roots(kind):
        for dp, _, files in os.walk(root):
            for f in files:
                if f.endswith(".json"):
                    try:
                        j = json.load(open(os.path.join(dp, f)))
                    except Exception:
                        continue
                    if isinstance(j, dict) and j.get("name"):
                        yield j


def find(kind, name):
    for j in all_presets(kind):
        if j["name"] == name:
            return j
    raise SystemExit(f"{kind} preset not found: {name!r} (try --list)")


META = {"name", "inherits", "include", "instantiation", "type", "from", "setting_id"}


def as_list(v):
    if isinstance(v, list):
        return v
    if isinstance(v, str) and v.strip().startswith("["):
        try:
            return json.loads(v.replace("'", '"'))
        except Exception:
            pass
    return [v] if v else []


def flat(kind, name, depth=0):
    """Resolve a preset the way Bambu Studio does: parent (`inherits`), then the templates it
    `include`s (newer system presets keep start/end G-code there), then the preset's own keys."""
    if depth > 20:
        raise SystemExit("inheritance loop")
    j = find(kind, name)
    base = flat(kind, j["inherits"], depth + 1) if j.get("inherits") else {}
    for inc in as_list(j.get("include")):
        t = flat(kind, inc, depth + 1)
        base.update({k: v for k, v in t.items() if k not in META})
    base.update(j)
    base.pop("inherits", None)
    base.pop("include", None)
    return base


def check_machine(j):
    """Bambu machines must get their own start G-code. Without it the CLI silently falls back to a
    generic one (moves Z before homing, purges at 205 C), which can fail Z homing on the printer."""
    g = j.get("machine_start_gcode", "")
    # same rule as src/start-gcode.ts: old ";===== machine: X1 ===" marker, or the newer ";=== X2D start gcode ==="
    # banner plus a real (non-comment) AMS command M620; the generic fallback has neither
    bambu = ";===== machine:" in g or (re.search(r"^;=+ *\S[^\n]*start gcode *=+", g, re.M | re.I)
                                      and re.search(r"^[ \t]*M620\b", g, re.M))
    if j.get("printer_model", "").startswith("Bambu Lab") and not bambu:
        raise SystemExit(f"machine preset {j.get('name')!r} resolved without Bambu's start G-code; "
                         "refusing to write it (please report this)")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--machine")
    ap.add_argument("--process")
    ap.add_argument("--filament")
    ap.add_argument("--out", default=os.path.expanduser("~/.bambu-mcp/presets"))
    ap.add_argument("--one-plate", action="store_true", default=True,
                    help="print all objects layer by layer on one plate (default)")
    ap.add_argument("--list", action="store_true")
    a = ap.parse_args()

    if a.list:
        if not os.path.isdir(os.path.join(STUDIO, "system")):
            raise SystemExit(f"No Bambu Studio presets found in {STUDIO}. Install Bambu Studio "
                             "(Flathub or standalone), open it once so it downloads its system presets, or set "
                             "BAMBU_STUDIO_CONFIG to its config folder.")
        for kind in ("machine", "process", "filament"):
            names = sorted({j["name"] for j in all_presets(kind) if j.get("instantiation", "true") != "false"})
            print(f"## {kind} ({len(names)})")
            for n in names:
                print("  " + n)
        return 0
    if not (a.machine and a.process and a.filament):
        ap.error("--machine, --process and --filament are required (or use --list)")

    os.makedirs(a.out, exist_ok=True)
    for key, name in (("machine", a.machine), ("process", a.process), ("filament", a.filament)):
        j = flat(key, name)
        j["name"] = name
        j["from"] = "system" if key == "machine" else "User"
        if key == "filament":
            j.pop("compatible_printers", None)  # the CLI rejects user filaments otherwise
        if key == "machine":
            check_machine(j)
        if key == "process" and a.one_plate:
            j["print_sequence"] = "by layer"
        path = os.path.join(a.out, f"{key}.json")
        json.dump(j, open(path, "w"), indent=1)
        print(f"{key:8s} {name}  ->  {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
