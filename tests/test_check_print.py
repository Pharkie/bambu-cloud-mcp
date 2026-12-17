import json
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
        for metadata, error in [('<filament id="2"/><filament id="2"/>', 'repeated filament IDs'),
                                ('<filament id="x"/>', 'invalid or repeated'),
                                ('<metadata key="outside" value="true"/>', 'outside the print area')]:
            with self.subTest(error=error):
                result = self.check([('Metadata/plate_1.gcode', '; fixture'),
                    ('Metadata/slice_info.config', '<config><plate><metadata key="index" value="1"/>' + metadata + '</plate></config>')])
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, result.stderr)

    def test_multi_filament_plate(self):
        # filaments 2 and 5 of a 16-filament project, as in a two-colour Bambu Studio job
        settings = json.dumps({'filament_colour': ['#FFFFFF'] * 16})
        result = self.check([('Metadata/plate_1.gcode', '; fixture'), ('Metadata/project_settings.config', settings),
            ('Metadata/slice_info.config', '<config><plate><metadata key="index" value="1"/>'
             '<filament id="2" type="PLA" color="#D6001C" used_g="4.5"/><filament id="5" type="PLA" color="#00AE42" used_g="x"/></plate></config>')])
        self.assertEqual(result.returncode, 0, result.stderr)
        info = json.loads(result.stdout)
        self.assertEqual(info['filament_count'], 16)
        self.assertEqual([(f['id'], f['color'], f['used_g']) for f in info['filaments']], [(2, '#D6001C', 4.5), (5, '#00AE42', None)])
        self.assertEqual(info['filament_type'], '', 'no single filament to describe')

    def test_filament_count_falls_back_to_highest_used(self):
        result = self.check([('Metadata/plate_1.gcode', '; fixture'),
            ('Metadata/slice_info.config', '<config><plate><metadata key="index" value="1"/><filament id="3" type="PLA"/></plate></config>')])
        self.assertEqual(json.loads(result.stdout)['filament_count'], 3)
