from pathlib import Path
import sys
import unittest


sys.path.insert(0, str(Path(__file__).parents[1] / "src"))
from bridge import normalize_xhs_handle


class BridgeTests(unittest.TestCase):
    def test_normalize_xhs_handle_accepts_stored_label(self):
        self.assertEqual(normalize_xhs_handle("小红书号：42375314546"), "42375314546")

    def test_normalize_xhs_handle_accepts_profile_variants(self):
        self.assertEqual(normalize_xhs_handle("小红书号: 42375314546"), "42375314546")
        self.assertEqual(normalize_xhs_handle("@42375314546"), "42375314546")
        self.assertEqual(normalize_xhs_handle("头像，42375314546"), "42375314546")
