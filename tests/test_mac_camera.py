import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from scripts.mac_camera import camera_session, camera_source, capture


class Camera(unittest.TestCase):
    @patch.dict("os.environ", {"BAMBU_CAMERA_EXPECTED_SERIAL": "test"})
    def test_selection(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "cameratools").mkdir()
            (root / "BambuStudio.conf").write_text(json.dumps({
                "app": {"user_last_selected_machine": "test"}
            }))
            file = root / "cameratools/url.txt"
            file.write_text("bambu:///camera?device=other")
            with self.assertRaises(ValueError):
                camera_session(root)
            file.write_text("bambu:///camera?device=test&private=example")
            camera_session(root)
            self.assertNotIn("example", str(camera_source(root)))
            for serial in ["", "another"]:
                with patch.dict("os.environ", {"BAMBU_CAMERA_EXPECTED_SERIAL": serial}):
                    with self.assertRaises(ValueError):
                        camera_session(root)

    @patch("scripts.mac_camera.camera_session", side_effect=["first", "second"])
    @patch("scripts.mac_camera.subprocess.Popen")
    @patch("scripts.mac_camera.subprocess.run")
    def test_changed_session_discards_frame(self, run, popen, _):
        popen.return_value.stderr = io.BytesIO()
        popen.return_value.stdout = io.BytesIO()
        run.return_value.returncode = 0
        run.return_value.stdout = b"\xff\xd8frame\xff\xd9"
        with self.assertRaisesRegex(ValueError, "session changed"):
            capture(Path("."))
        popen.return_value.terminate.assert_called_once()

    @patch("scripts.mac_camera.camera_session")
    @patch("scripts.mac_camera.subprocess.Popen")
    @patch("scripts.mac_camera.subprocess.run")
    def test_decode_failure_closes_source(self, run, popen, _):
        popen.return_value.stderr = io.BytesIO()
        popen.return_value.stdout = io.BytesIO()
        run.return_value.returncode = 1
        with self.assertRaises(ValueError):
            capture(Path("."))
        popen.return_value.terminate.assert_called_once()
        popen.return_value.wait.assert_called_once()

    @unittest.skipIf(sys.platform == "win32", "runs #! executables (mac_camera.py and a /bin/sh helper), which Windows cannot")
    @patch.dict("os.environ", {"BAMBU_CAMERA_EXPECTED_SERIAL": "test"})
    def test_executable_captures_private_jpeg(self):
        import os
        import shutil
        import subprocess
        if not shutil.which("ffmpeg"):
            self.skipTest("ffmpeg unavailable")
        encoders = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True)
        if b"libx264 " not in encoders.stdout:
            self.skipTest("fixture needs libx264")
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "Library/Application Support/BambuStudio"
            tools = root / "cameratools"
            tools.mkdir(parents=True)
            (root / "plugins").mkdir()
            (root / "BambuStudio.conf").write_text(json.dumps({
                "app": {"user_last_selected_machine": "test"}
            }))
            (tools / "url.txt").write_text("bambu:///tutk?device=test&passwd=private")
            helper = tools / "bambu_source"
            helper.write_text("""#!/bin/sh
case "$1" in
  *private*) exit 1 ;;
  bambu:///camera/*) ;;
  *) exit 1 ;;
esac
exec ffmpeg -loglevel error -f lavfi -i color=blue:size=128x96 -frames:v 4 -c:v libx264 -f h264 pipe:1
""")
            helper.chmod(0o700)
            output = Path(folder) / "frame.jpg"
            script = Path(__file__).resolve().parents[1] / "scripts/mac_camera.py"
            def invoke():
                return subprocess.run([str(script), str(output)], capture_output=True,
                                      env={**os.environ, "HOME": folder}, timeout=12)
            result = invoke()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, b"")
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)
            self.assertTrue(output.read_bytes().startswith(b"\xff\xd8"))
            output.write_bytes(b"existing")
            self.assertNotEqual(invoke().returncode, 0)
            self.assertEqual(output.read_bytes(), b"existing")

            output.unlink()
            helper.write_text("""#!/bin/sh
for i in 1 2 3; do
    echo 'private IOTC_Connect_ByUIDEx failed -90' >&2
done
exec sleep 20
""")
            result = invoke()
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b"Play live video", result.stderr)
            self.assertNotIn(b"private", result.stderr)
            self.assertFalse(output.exists())
