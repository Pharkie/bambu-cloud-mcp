import io
import os
import ssl
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from scripts import mac_lan_camera as lan


def packet(payload, seq=1, mark=True):
    rtp = bytes([128, 224 if mark else 96]) + seq.to_bytes(2, "big") + bytes(8) + payload
    return b"$\0" + len(rtp).to_bytes(2, "big") + rtp


class LocalCamera(unittest.TestCase):
    @patch.object(lan.socket, "create_connection")
    @patch.object(ssl.SSLContext, "wrap_socket", autospec=True)
    @patch.object(ssl.SSLContext, "load_verify_locations")
    def test_legacy_x1c_ca_still_requires_verified_printer(self, load, wrap, connect):
        tls = wrap.return_value.__enter__.return_value
        tls.getpeercert.side_effect = [{"subject": ((("commonName", "selected"),),)}, b"leaf"]
        camera, leaf = lan.camera_context("192.168.1.7", "selected")
        issuer = wrap.call_args.args[0]
        self.assertFalse(issuer.verify_flags & ssl.VERIFY_X509_STRICT)
        self.assertEqual(issuer.verify_mode, ssl.CERT_REQUIRED)
        load.assert_any_call(cafile=lan.CA)
        self.assertEqual(camera.verify_mode, ssl.CERT_REQUIRED)
        self.assertEqual(leaf, b"leaf")
        load.assert_any_call(cadata=leaf)

    @patch.object(lan.socket, "create_connection")
    @patch.object(ssl.SSLContext, "wrap_socket")
    @patch.object(ssl.SSLContext, "load_verify_locations")
    def test_wrong_certificate_serial_stops_before_video(self, load, wrap, connect):
        tls = wrap.return_value.__enter__.return_value
        tls.getpeercert.return_value = {"subject": ((("commonName", "other"),),)}
        with self.assertRaisesRegex(ValueError, "Wrong printer"):
            lan.snapshot("192.168.1.7", "selected", "test")
        connect.assert_called_once_with(("192.168.1.7", 8883), timeout=3)
        tls.sendall.assert_not_called()

    def test_interleaved_control_before_play_response(self):
        control = b"$\x01\x00\x06ab\r\ncd"
        stream = io.BytesIO(control * 2 + b"RTSP/1.0 200 OK\r\nCSeq: 4\r\n")
        self.assertEqual(lan.read_status(stream), b"200")
        self.assertEqual(stream.readline(), b"CSeq: 4\r\n")
        for bad in (control[:-1], b"", control * 65, b"garbage 200 OK\r\n"):
            with self.assertRaises(ValueError):
                lan.read_status(io.BytesIO(bad))

    @patch.dict(
        os.environ, {"BAMBU_CAMERA_EXPECTED_SERIAL": "selected", "BAMBU_CAMERA_HOST": "192.168.1.7"}
    )
    @patch.object(lan, "snapshot")
    def test_wrong_selection_or_public_host_never_connects(self, snap):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "BambuStudio.conf").write_text('{"app":{"user_last_selected_machine":"other"}}')
            with self.assertRaises(ValueError):
                lan.capture(root)
            os.environ["BAMBU_CAMERA_HOST"] = "203.0.113.1"
            with self.assertRaises(ValueError):
                lan.capture(root)
            snap.assert_not_called()

    @patch.object(lan.socket, "create_connection")
    @patch.object(lan, "camera_context")
    def test_pin_checked_before_sending_requests(self, context, connect):
        ctx = MagicMock()
        context.return_value = (ctx, b"expected")
        tls = ctx.wrap_socket.return_value.__enter__.return_value
        tls.getpeercert.return_value = b"other"
        with self.assertRaisesRegex(ValueError, "certificate mismatch"):
            lan.snapshot("192.168.1.7", "selected", "test")
        tls.sendall.assert_not_called()

    @patch.object(lan.subprocess, "run")
    def test_keyframe_reassembled_before_decode(self, run):
        run.return_value.stdout = b"\xff\xd8test\xff\xd9"
        stream = io.BytesIO(packet(b"\x7c\x85ab", 65535, False) + packet(b"\x7c\x45cd", 0))
        self.assertEqual(lan.decode(stream, "", time.monotonic() + 1), run.return_value.stdout)
        self.assertEqual(run.call_args.kwargs["input"], b"\0\0\0\1\x65abcd")
        self.assertNotIn("rtsps", str(run.call_args.args))

    @patch.object(lan.subprocess, "run")
    def test_interrupted_video_never_decoded(self, run):
        for data in [
            packet(b"\x65ab")[:-1],
            packet(b"\x7c\x85ab"),
            packet(b"\x7c\x85ab", 1, False) + packet(b"\x7c\x45cd", 3),
        ]:
            with self.assertRaises(ValueError):
                lan.decode(io.BytesIO(data), "", time.monotonic() + 1)
        run.assert_not_called()
