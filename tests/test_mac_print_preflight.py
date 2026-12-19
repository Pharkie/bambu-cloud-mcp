import importlib.util
import tempfile
import unittest
import zipfile
from unittest import mock
from pathlib import Path

spec = importlib.util.spec_from_file_location("doctor", Path(__file__).resolve().parents[1] / "scripts/mac-print-preflight.py")
doctor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(doctor)


class PlateReview(unittest.TestCase):
    def fixture(self, model, *, plates=1, name="Metadata/slice_info.config",
                index=1, extra="", gcode="; fixture only"):
        path = Path(self.tmp.name) / "fixture.gcode.3mf"
        with zipfile.ZipFile(path, "w") as f:
            f.writestr(name, f'<config><plate><metadata key="index" value="{index}"/>'
                       f'<metadata value="{model}" key="printer_model_id"/>{extra}</plate></config>')
            for n in range(1, plates + 1):
                f.writestr(f"Metadata/plate_{n}.gcode", gcode)
        return path

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def test_x2d(self):
        self.assertEqual(doctor.plate_review(self.fixture("N6")), {"connect_candidate": True, "model_id": "N6", "plate_count": 1})

    def test_blank_cli_id(self):
        self.assertFalse(doctor.plate_review(self.fixture(""))["connect_candidate"])

    def test_other_printer(self):
        self.assertFalse(doctor.plate_review(self.fixture("BL-P001"))["connect_candidate"])

    def test_multiple_plates(self):
        self.assertFalse(doctor.plate_review(self.fixture("N6", plates=2))["connect_candidate"])

    def test_missing_metadata(self):
        self.assertFalse(doctor.plate_review(self.fixture("N6", name="other"))["connect_candidate"])

    def test_ambiguous_or_unusable_plate(self):
        for fields in ({"index": 2}, {"gcode": " "}, {"extra": '<metadata key="outside" value="true"/>'},
                       {"extra": '<metadata key="printer_model_id" value="N6"/>'}, {"extra": "<bad>"}):
            with self.subTest(fields=fields):
                self.assertFalse(doctor.plate_review(self.fixture("N6", **fields))["connect_candidate"])

    def test_bad_zip(self):
        path = Path(self.tmp.name) / "bad.3mf"
        path.write_text("not a zip")
        self.assertFalse(doctor.plate_review(path)["connect_candidate"])


class PluginCheck(unittest.TestCase):
    @mock.patch.object(doctor.subprocess, "run")
    def test_static_by_default_and_no_load_on_invalid_signature(self, run):
        path = Path(__file__)
        with mock.patch.object(doctor, "signed", return_value=True):
            self.assertTrue(doctor.native_plugin(path)["signature_valid"])
        with mock.patch.object(doctor, "signed", return_value=False):
            self.assertNotIn("plugin_version", doctor.native_plugin(path, True))
        run.assert_not_called()

    @mock.patch.object(doctor, "signed", return_value=True)
    @mock.patch.object(doctor, "READER", Path(__file__))
    @mock.patch.object(doctor.subprocess, "run")
    def test_isolated_probe_reports_only_version(self, run, signed):
        run.return_value = mock.Mock(returncode=0, stdout=b"02.09.02.50\n")
        result = doctor.native_plugin(Path(__file__), True)
        self.assertEqual(result["plugin_version"], "02.09.02.50")
        argv = run.call_args.args[0]
        self.assertEqual(argv[0], "/usr/bin/sandbox-exec")
        self.assertIn("(deny network*)", argv[2])
        self.assertIn("(deny file-write*)", argv[2])
        run.return_value.stdout = b"private-path 02.09.02.50"
        self.assertNotIn("private-path", str(doctor.native_plugin(Path(__file__), True)))
        run.reset_mock()
        run.side_effect = OSError("private-path")
        result = doctor.native_plugin(Path(__file__), True)
        self.assertNotIn("private-path", str(result))
        self.assertNotIn("plugin_version", result)
        run.assert_called_once()


if __name__ == "__main__":
    unittest.main()
