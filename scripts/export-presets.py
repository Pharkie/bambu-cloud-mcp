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
import argparse, glob, json, os, sys

STUDIO = os.path.expanduser("~/.var/app/com.bambulab.BambuStudio/config/BambuStudio")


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


def flat(kind, name, depth=0):
    if depth > 20:
        raise SystemExit("inheritance loop")
    j = find(kind, name)
    base = flat(kind, j["inherits"], depth + 1) if j.get("inherits") else {}
    base.update(j)
    base.pop("inherits", None)
    return base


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
        if key == "process" and a.one_plate:
            j["print_sequence"] = "by layer"
        path = os.path.join(a.out, f"{key}.json")
        json.dump(j, open(path, "w"), indent=1)
        print(f"{key:8s} {name}  ->  {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
