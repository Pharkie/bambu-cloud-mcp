import importlib.util
import unittest

if importlib.util.find_spec("PIL"):
    from scripts import analyze_model as model
else:
    model = None


def square(x, y, size, z, up):
    a, b = (x, y, z), (x + size, y, z)
    c, d = (x + size, y + size, z), (x, y + size, z)
    return [(a,b,c), (a,c,d)] if up else [(a,d,b), (d,c,b)]


@unittest.skipUnless(model and model.polygons is not None, "needs Pillow and Shapely 2")
class Contacts(unittest.TestCase):
    def analyse(self, x, z=1):
        # Two colours with different triangulations across the same plane.
        base = square(0,0,20,0,False) + square(0,0,20,1,True)
        return model.analyse(base + square(x,5,10,z,False), 45)

    def test_supported(self):
        report, highlights = self.analyse(5)
        self.assertEqual(report["overhang_cm2"], 0)
        self.assertEqual(highlights, {})
        self.assertEqual(report["bed_contact_cm2"], 4)

    def test_half_ledge(self):
        self.assertEqual(self.analyse(15)[0]["overhang_cm2"], 0.5)

    def test_gap(self):
        self.assertEqual(self.analyse(5,1.01)[0]["overhang_cm2"], 1)

    def test_separate(self):
        self.assertEqual(self.analyse(30)[0]["overhang_cm2"], 1)

    def test_without_shapely_preserves_original_measurement(self):
        from unittest.mock import patch
        with patch.object(model, "polygons", None):
            report, highlights = self.analyse(5)
        self.assertEqual(report["overhang_cm2"], 1)
        self.assertTrue(highlights)
        self.assertIn("unavailable", report["horizontal_contact_check"])
