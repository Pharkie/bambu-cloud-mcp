import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/export-presets.py'


def studio(env, home, platform="linux"):
    spec = importlib.util.spec_from_file_location('export_presets', SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    with mock.patch.object(sys, 'platform', platform), mock.patch.dict(os.environ, {'HOME': home, 'USERPROFILE': home, **env}, clear=False):
        for k in ('BAMBU_STUDIO_CONFIG', 'BAMBU_STUDIO_BIN', 'APPDATA'):
            if k not in env:
                os.environ.pop(k, None)
        spec.loader.exec_module(mod)
    return mod.STUDIO


class StudioPath(unittest.TestCase):
    # expanduser("~/x/y") keeps the forward slashes on Windows, so compare normalised paths
    def assertPath(self, got, want):
        self.assertEqual(os.path.normpath(got), os.path.normpath(want))

    def test_env_override(self):
        with tempfile.TemporaryDirectory() as home:
            self.assertPath(studio({'BAMBU_STUDIO_CONFIG': '/cfg'}, home), '/cfg')

    def test_forced_standalone_ignores_flatpak(self):
        with tempfile.TemporaryDirectory() as home:
            (Path(home) / '.var/app/com.bambulab.BambuStudio/config/BambuStudio').mkdir(parents=True)
            self.assertPath(studio({'BAMBU_STUDIO_BIN': '/x/bambu-studio'}, home), os.path.join(home, '.config/BambuStudio'))

    def test_config_beats_forced_standalone(self):
        with tempfile.TemporaryDirectory() as home:
            self.assertPath(studio({'BAMBU_STUDIO_BIN': '/x/bs', 'BAMBU_STUDIO_CONFIG': '/cfg'}, home), '/cfg')

    def test_flatpak_when_present(self):
        with tempfile.TemporaryDirectory() as home:
            flat = Path(home) / '.var/app/com.bambulab.BambuStudio/config/BambuStudio'
            flat.mkdir(parents=True)
            self.assertPath(studio({}, home), str(flat))

    def test_mac_uses_application_support_and_honours_override(self):
        with tempfile.TemporaryDirectory() as home:
            (Path(home) / '.var/app/com.bambulab.BambuStudio/config/BambuStudio').mkdir(parents=True)
            self.assertPath(studio({}, home, 'darwin'), os.path.join(home, 'Library/Application Support/BambuStudio'))
            self.assertPath(studio({'BAMBU_STUDIO_CONFIG': '/cfg'}, home, 'darwin'), '/cfg')

    def test_windows_uses_appdata_and_honours_override(self):
        with tempfile.TemporaryDirectory() as home:
            (Path(home) / '.var/app/com.bambulab.BambuStudio/config/BambuStudio').mkdir(parents=True)
            appdata = os.path.join(home, 'Jörg Roaming')
            self.assertPath(studio({'APPDATA': appdata}, home, 'win32'), os.path.join(appdata, 'BambuStudio'))
            self.assertPath(studio({}, home, 'win32'), os.path.join(home, 'AppData', 'Roaming', 'BambuStudio'))
            self.assertPath(studio({'APPDATA': appdata, 'BAMBU_STUDIO_CONFIG': '/cfg'}, home, 'win32'), '/cfg')

    def test_native_otherwise(self):
        with tempfile.TemporaryDirectory() as home:
            self.assertPath(studio({}, home), os.path.join(home, '.config/BambuStudio'))


def load():
    spec = importlib.util.spec_from_file_location('export_presets', SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class StartGcodeCheck(unittest.TestCase):
    def check(self, gcode):
        load().check_machine({'name': 'm', 'printer_model': 'Bambu Lab X', 'machine_start_gcode': gcode})

    def test_accepts_machine_marker(self):
        self.check(';===== machine: X1 =========================\nG28\n')

    def test_accepts_model_start_gcode_marker(self):
        self.check(';M1002 set_flag extrude_cali_flag=1\n\n;======== X2D start gcode==========\nG28\nM620 S255\n')

    def test_rejects_banner_without_ams(self):
        with self.assertRaises(SystemExit):
            self.check(';======== X2D start gcode==========\nG28\n')

    def test_rejects_m620_only_in_comment(self):
        with self.assertRaises(SystemExit):
            self.check(';======== X2D start gcode==========\nG28\n; M620 disabled\n')

    def test_rejects_generic_fallback(self):
        with self.assertRaises(SystemExit):
            self.check('G90\nG28 ; home\n')


if __name__ == '__main__':
    unittest.main()
