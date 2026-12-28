"""No phone, model provider or Appium server required."""
from pathlib import Path
import json
import os
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
import bridge
import xhs_comments as xhs


def comment(body, name="昵称", reply=False, count="", count_y=420):
    return f'''<node long-clickable="true" clickable="true" bounds="[{130 if reply else 0},200][1080,550]">
        <node clickable="true" text="{name}"/>
        {'<node text="作者"/>' if reply else ''}
        <node long-clickable="true" text="{body}"/>
        <node text="昨天 广东 回复"/>
        <node text="{count}" bounds="[900,{count_y}][960,{count_y + 50}]"/>
    </node>'''


def page(rows, start=False, bottom=False):
    return f'''<hierarchy><node class="android.widget.TextView" text="博主"/>
        <node class="androidx.recyclerview.widget.RecyclerView" bounds="[0,100][1080,2000]">
        {'<node text="共 263 条评论"/>' if start else ''}
        {rows}
        {'<node text="已到底"/>' if bottom else ''}
        </node><node content-desc="评论 263" clickable="true"/></hierarchy>'''


class Phone:
    current_activity = 'NoteDetailActivity'
    current_package = 'com.xingin.xhs'

    def __init__(self, frames):
        self.frames = frames
        self.swipes = []
        self.taps = []

    @property
    def page_source(self):
        return self.frames[0]

    def swipe(self, x, start, x2, end, duration):
        self.swipes.append(start < end)
        if len(self.frames) > 1:
            self.frames.pop(0)

    def find_elements(self, by, selector):
        def click():
            self.taps.append(selector)
            self.frames.pop(0)
        return [SimpleNamespace(click=click)]


class TestComments(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(folder.name)
        self.enterContext(patch.object(xhs.time, "sleep"))

    def test_markup_and_stale_number(self):
        p = xhs.xhs_page(page(comment('8', reply=True, count='2', count_y=850) +
                              comment("展开 3 条回复") + comment("已到底") + comment("👍")))
        self.assertFalse(p["bottom"])
        self.assertEqual(p["controls"], [])
        self.assertTrue(p["rows"][0]["owner"])
        self.assertNotEqual(p["rows"][0]["likes"], '2')
        self.assertEqual(p["rows"][-1]["text"], '👍')

    def test_middle_rewinds_expands_scans_over_ten_screens_and_retains_end(self):
        button = '<node clickable="true" bounds="[0,600][1080,680]"><node text="展开 1 条回复"/></node>'
        frames = [page(comment("1")), page(comment("1") + button, start=True)]
        frames.extend(page(comment(str(i)) + comment(str(i+1)), start=i == 1, bottom=i == 15)
                      for i in range(1, 16))
        phone = Phone(frames)
        flow = SimpleNamespace(driver=SimpleNamespace(driver=phone), resume_current=True,
                               _resume_current_page=lambda: True, content_agent=SimpleNamespace(available=False))
        xhs.run_opinion(flow)
        report = json.loads(Path('result.json').read_text(encoding='utf8'))['records'][0]
        self.assertEqual(len(report["comments"]), 16)
        self.assertEqual(report["comments"][-1]["text"], '16')
        self.assertTrue(report['bottom'] and report['start'])
        self.assertEqual(phone.swipes, [True] + [False] * 14)
        self.assertEqual(len(phone.taps), 1)
        self.assertFalse(report['analysis'])

    def test_stuck_is_partial_and_never_taps_content(self):
        phone = Phone([page(comment("查看被折叠的评论"), start=True)])
        report, _ = xhs.collect_opinion(SimpleNamespace(driver=SimpleNamespace(driver=phone)))
        self.assertFalse(report['bottom'])
        self.assertEqual(len(phone.swipes), 3)
        self.assertFalse(phone.taps)

    def test_generic_checkpoint_only_when_enabled(self):
        for enabled in (False, True):
            d = SimpleNamespace(key_result=SimpleNamespace(add=lambda **row: None))
            bridge.Evidence().attach(d, enabled)
            d.key_result.add(nickname='a', comment_text='第一条')
            d.key_result.add(nickname='a', comment_text='第二条')
            path = Path("collection.json")
            self.assertEqual(path.exists(), enabled)
        self.assertEqual(len(json.loads(path.read_text(encoding='utf8'))["records"]), 2)


if __name__ == '__main__':
    unittest.main()
