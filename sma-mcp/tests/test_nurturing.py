"""Exercise the packaged scripts and the real SMA driver without a phone or network."""
from importlib.util import find_spec
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
import bridge


@unittest.skipUnless(find_spec("sma_autoui"), "requires the SMA venv")
class NurturingTests(unittest.TestCase):
    def run_script(self, platform, missing=None):
        with tempfile.TemporaryDirectory() as temp, patch.dict(
            os.environ, RUNTIME_MODE="local", ARTIFACT_DIR=temp, LIVE_BOARD_ALL="0"
        ):
            cwd = os.getcwd()
            os.chdir(temp)
            try:
                return self.simulate(platform, missing)
            finally:
                os.chdir(cwd)

    def simulate(self, platform, missing):
        from lxml import etree
        specs = json.loads((ROOT / "plugin/sma_script_specs.json").read_text("utf8"))
        spec = next(s for s in specs if s["platform"] == platform and s["id"].endswith("_keyword_nurturing"))
        source = ROOT / "plugin/script" / (spec["source"] + ".py")
        mod = bridge.load_script({"source": source.read_text("utf8")})
        driver = mod.Driver(mod.Device("fixture", 5037), "http://127.0.0.1:9", "job", {},
                            app_name=platform, task_name="Loop SMA", auto_recover=False)
        driver._appium_session.driver = SimpleNamespace(current_package=spec["app"], page_source=(
            '<node text="首页" selected="true"/>' if platform == "xhs" else
            '<node package="com.ss.android.ugc.aweme" text="推荐" selected="true"/>'))
        driver.random_wait = Mock()
        driver.press_keycode = Mock()
        driver.tap_by_adb = Mock(side_effect=AssertionError("unexpected interaction"))
        driver.smart_swipe = lambda *a, **k: setattr(driver, "_deadline_at", 1)

        def find(*args, intent=None, locators=None, **kwargs):
            action = intent[0] if intent else ""
            found = action != missing and action not in ("检测笔记列表", "点击视频 tab")
            if action in ("点击搜索", "点击搜索确认", "点击搜索按钮"):
                xml = {
                    "点击搜索": '<android.view.ViewGroup content-desc="搜索"/>',
                    "点击搜索确认": '<android.widget.TextView text="搜索" clickable="true"/>',
                    "点击搜索按钮": '<android.view.View content-desc="搜索，按钮"/>',
                }[action]
                tree = etree.fromstring("<hierarchy>" + xml + "</hierarchy>")
                found &= any(tree.xpath(path) for by, path in locators if by == "xpath")
            return SimpleNamespace(element=Mock() if found else None)

        driver.find_element = find
        bridge.run_business(mod, driver, dict(spec=spec, id="job", account="fixture", params=dict(
            run_seconds=10, search_action_prob=100, search_keywords="潮玩")))
        return json.loads(Path("result.json").read_text("utf8"))["records"][0]

    def test_xhs_search(self):
        self.assertEqual(self.run_script("xhs")["searches"], {"潮玩": 1})

    def test_missing_search_stops_with_stage(self):
        for platform, step in [("xhs", "点击搜索"), ("xhs", "点击搜索确认"), ("douyin", "点击搜索按钮")]:
            with self.subTest(step=step), self.assertRaises(RuntimeError) as failure:
                self.run_script(platform, step)
            self.assertEqual(bridge.failure_code(failure.exception), 26)
            self.assertIn("未找到搜索", bridge.failure_detail(failure.exception))

    def test_douyin_defaults_never_inherit_upstream_follow_or_search(self):
        spec = dict(kind="nurture", fields={}, flow="DouyinNurturing", gates=["点赞"])
        args = bridge.business_params(spec, {"run_seconds": 60})
        self.assertEqual(args, dict(run_seconds=60, search_action_prob=0, search_keywords="",
                                    collect_action_prob=0, like_action_prob=10))
        spec["gates"] = []
        args = bridge.business_params(spec, {"run_seconds": 60, "search_keywords": "潮玩",
                                             "like_action_prob": 80, "collect_action_prob": 80})
        self.assertEqual(args["like_action_prob"], 0)
        self.assertEqual(args["collect_action_prob"], 0)

    def test_douyin_search(self):
        self.assertEqual(self.run_script("douyin")["searches"], {"潮玩": 1})


if __name__ == "__main__":
    unittest.main()
