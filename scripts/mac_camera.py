#!/usr/bin/env python3
"""One JPEG from Bambu Studio's installed camera helper. Never print the camera URL."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import sys
import urllib.parse as url


def camera_session(studio):
    cfg = json.loads((studio / "BambuStudio.conf").read_text())
    selected = cfg["app"]["user_last_selected_machine"]
    file = studio / "cameratools/url.txt"
    target = url.urlsplit(file.read_text().strip())
    if (not selected or selected != os.environ.get("BAMBU_CAMERA_EXPECTED_SERIAL") or
            target.scheme != "bambu" or target.netloc or
            url.parse_qs(target.query, keep_blank_values=True).get("device") != [selected]):
        raise ValueError("No matching camera")
    return target


def camera_source(studio):
    file = studio / "cameratools/url.txt"
    # Match Studio's MediaPlayCtrl. Only the filename is passed to the helper.
    return [studio / "cameratools/bambu_source", "bambu:///camera/" + url.quote(str(file))]


class CameraConnectionError(Exception):
    pass


def watch_connection(source, rejected):
    # Helper diagnostics can contain credentials. Only retain a failure flag.
    failures = 0
    for line in iter(lambda: source.stderr.readline(4096), b""):
        if re.search(rb"IOTC_Connect_ByUIDEx.*failed.*(?<!\d)-90\b", line):
            failures += 1
            if failures == 3 and source.poll() is None:
                rejected.set()
                source.terminate()


def capture(studio):
    session = camera_session(studio)
    source = subprocess.Popen(camera_source(studio), cwd=studio / "plugins",
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE)
    rejected = threading.Event()
    watcher = threading.Thread(target=watch_connection, args=(source, rejected), daemon=True)
    watcher.start()
    try:
        result = subprocess.run([
            "ffmpeg", "-loglevel", "error", "-analyzeduration", "10", "-probesize", "3200",
            "-f", "h264", "-i", "pipe:0", "-frames:v", "1", "-q:v", "3",
            "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"
        ], stdin=source.stdout, capture_output=True, timeout=8)
        if rejected.is_set():
            raise CameraConnectionError()
        data = result.stdout
        if result.returncode or not data.startswith(b"\xff\xd8") or not data.endswith(b"\xff\xd9"):
            raise ValueError("No JPEG")
        # Studio owns url.txt and may have switched streams while we decoded.
        if camera_session(studio) != session:
            raise ValueError("Camera session changed")
        return data
    finally:
        source.stdout.close()
        source.terminate()
        try:
            source.wait(1)
        except subprocess.TimeoutExpired:
            source.kill()
            source.wait()
        watcher.join(1)
        source.stderr.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", help="New private JPEG path supplied by the MCP server")
    args = parser.parse_args()
    try:
        frame = capture(Path.home() / "Library/Application Support/BambuStudio")
        fd = os.open(args.output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as out:
            out.write(frame)
    except CameraConnectionError:
        sys.exit("BAMBU_CAMERA_CONNECT_90: Play live video in Bambu Studio, then retry.")
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        sys.exit("No snapshot saved. Check Studio camera setup, printer selection and ffmpeg.")


if __name__ == "__main__":
    main()
