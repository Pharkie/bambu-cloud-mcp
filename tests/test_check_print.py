import subprocess
import sys
import tempfile
import unittest
import warnings
import zipfile
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/check_print.py'


class Preflight(unittest.TestCase):
    def check(self, entries, plate=1):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / 'fixture.3mf'
            with warnings.catch_warnings(), zipfile.ZipFile(file, 'w') as archive:
                warnings.simplefilter('ignore', UserWarning)
                for path, contents in entries:
                    archive.writestr(path, contents)
            return subprocess.run([sys.executable, SCRIPT, file, str(plate)], capture_output=True, text=True)

    def test_selected_plate(self):
        self.assertEqual(self.check([('Metadata/plate_2.gcode', '; fixture')], 2).returncode, 0)

    def test_unsliced(self):
        result = self.check([('3D/3dmodel.model', 'fixture')])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('not sliced', result.stderr)

    def test_wrong_plate(self):
        result = self.check([('Metadata/plate_1.gcode', '; fixture')], 2)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Sliced plates: 1', result.stderr)

    def test_duplicate(self):
        result = self.check([('Metadata/plate_1.gcode', '; fixture')] * 2)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('duplicate', result.stderr)

    def test_empty(self):
        result = self.check([('Metadata/plate_1.gcode', '\n')])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('empty', result.stderr)

    def test_conflicting_metadata(self):
        for metadata, error in [('<filament id="1"/><filament id="2"/>', 'multi-filament'),
                                ('<filament id="2"/>', 'different filament ID'),
                                ('<metadata key="outside" value="true"/>', 'outside the print area')]:
            with self.subTest(error=error):
                result = self.check([('Metadata/plate_1.gcode', '; fixture'),
                    ('Metadata/slice_info.config', '<config><plate><metadata key="index" value="1"/>' + metadata + '</plate></config>')])
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, result.stderr)
