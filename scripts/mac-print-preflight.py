#!/usr/bin/env python3
"""Check a Mac installation and optional sliced X2D file without contacting a printer."""
import argparse
import json
import os
import platform
import re
import subprocess
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

METADATA = "Metadata/slice_info.config"
PLATE = re.compile(r"Metadata/plate_([1-9][0-9]*)\.gcode")
READER = Path(__file__).resolve().with_name("mac-plugin-version")


def plate_review(path: Path) -> dict:
    """Report only structural checks. Never extract, modify or launch a file."""
    try:
        with zipfile.ZipFile(path) as archive:
            names = archive.namelist()
            plates = [match for name in names if (match := PLATE.fullmatch(name))]
            if len(plates) != 1:
                return {"connect_candidate": False, "reason": "expected one sliced plate", "plate_count": len(plates)}
            if names.count(METADATA) != 1 or archive.getinfo(METADATA).file_size > 2_000_000:
                return {"connect_candidate": False, "reason": "missing, repeated or oversized metadata"}
            with archive.open(plates[0].group()) as stream:
                if not stream.read(4096).strip():
                    return {"connect_candidate": False, "reason": "empty G-code"}
            nodes = ET.fromstring(archive.read(METADATA)).findall("plate")
    except (OSError, ValueError, RuntimeError, LookupError, ET.ParseError, zipfile.BadZipFile):
        return {"connect_candidate": False, "reason": "could not read sliced 3MF"}
    if len(nodes) != 1:
        return {"connect_candidate": False, "reason": "expected one plate in metadata"}

    def values(key):
        return [item.get("value") for item in nodes[0].findall("metadata") if item.get("key") == key]

    if values("index") != [plates[0].group(1)] or "true" in values("outside"):
        return {"connect_candidate": False, "reason": "plate index mismatch or object outside plate"}
    if values("printer_model_id") != ["N6"]:
        return {"connect_candidate": False, "reason": "missing or ambiguous X2D model ID"}
    return {"connect_candidate": True, "plate_count": 1, "model_id": "N6"}


def signed(path: Path) -> bool:
    if not path.exists():
        return False
    try:
        return subprocess.run(
            ["/usr/bin/codesign", "--verify", "--strict", str(path)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=8
        ).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def native_plugin(path: Path, probe: bool = False) -> dict:
    result = {"present": path.is_file(), "signature_valid": path.is_file() and signed(path)}
    if not probe:
        return result
    if not result["signature_valid"] or not READER.is_file():
        result["version_probe"] = "requires a verified plugin and built helper"
        return result
    # Keep diagnostics shareable even if the plugin emits paths or arbitrary text.
    try:
        child = subprocess.run(
            ["/usr/bin/sandbox-exec", "-p",
             "(version 1) (allow default) (deny network*) (deny file-write*)",
             str(READER), str(path)],
            env={"PATH": "/usr/bin:/bin"}, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8
        )
        if child.returncode == 0 and re.fullmatch(rb"[0-9]{1,4}(?:\.[0-9]{1,4}){2,3}", child.stdout.strip()):
            result["plugin_version"] = child.stdout.strip().decode("ascii")
        else:
            result["version_probe"] = "isolated probe failed or version unavailable"
    except (OSError, subprocess.TimeoutExpired):
        result["version_probe"] = "isolated probe unavailable or timed out"
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--probe", action="store_true", help="Read the plugin version in an isolated child")
    parser.add_argument("--plate", type=Path, help="Check a local sliced X2D 3MF for Connect review")
    args = parser.parse_args()
    home = Path.home()
    result = {"platform": platform.system(), "architecture": platform.machine()}
    if result["platform"] == "Darwin":
        config = Path(os.environ.get("BAMBU_STUDIO_CONFIG") or home / "Library/Application Support/BambuStudio")
        result["mac_network_plugin"] = native_plugin(config / "plugins/libbambu_networking.dylib", args.probe)
        targets = (home / "Applications/Bambu Connect.app", Path("/Applications/Bambu Connect.app"))
        result["connect_signed_app_present"] = any(p.is_dir() and signed(p) for p in targets)
    if args.plate is not None:
        result["plate"] = plate_review(args.plate)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
