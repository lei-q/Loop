"""Offline public-page fixtures. Run with the video runtime Python."""
import base64
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch

path = Path(__file__).resolve().parents[1] / "src-tauri/src/creative/resolve_video.py"
spec = importlib.util.spec_from_file_location("resolver", path)
resolver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(resolver)


def response(url, data):
    return {"url": url, "mime": "text/html", "body": base64.b64encode(data.encode()).decode(),
            "hls": data.startswith("#EXTM3U")}


def state(key, obj):
    return "<script>window." + key + "=" + json.dumps(obj) + ";</script>"


class Links(unittest.TestCase):
    def run_page(self, url, pages, expected):
        requests = []

        def fetch(src, mode="page"):
            requests.append((src, mode))
            if mode in ("page", "metadata"):
                return response(src, pages[src])
            return {"url": src, "saved": True}

        with patch.object(resolver, "get", fetch), patch.object(resolver, "dynamic", return_value=[]), \
                patch.object(resolver, "extract", return_value=[]):
            result = resolver.resolve(url)
        self.assertEqual(requests, [(url, "page"), *expected])
        return result

    def test_page(self):
        page = "https://example.com/article"
        for html in ['<video><source src="/a.mp4"></video>', '<meta property="og:video" content="/a.mp4">',
                     '<script type="application/ld+json">{"@graph":[{"@type":"VideoObject","contentUrl":"/a.mp4"}]}</script>']:
            self.run_page(page, {page: html}, [("https://example.com/a.mp4", "video")])

    def test_douyin(self):
        page = "https://www.douyin.com/video/12345678901"
        share = "https://www.iesdouyin.com/share/video/12345678901/"
        item = {"aweme_id": "12345678901", "video": {"play_addr": {"url_list": ["https://v.example/1"]}}}
        html = state("_ROUTER_DATA", {"loaderData": {"video": {"videoInfoRes": {"item_list": [item]}}}})
        self.run_page(page, {page: "", share: html}, [(share, "metadata"), ("https://v.example/1", "video")])

    def test_xhs(self):
        page = "https://www.xiaohongshu.com/explore/123"
        note = {"video": {"media": {"stream": {"h264": [{"masterUrl": "//v.example/a"}]}}}}
        html = state("__INITIAL_STATE__", {"note": {"noteDetailMap": {"123": {"note": note}}}})
        self.run_page(page, {page: html}, [("https://v.example/a", "video")])

    def test_xhs_mobile_share_and_backup(self):
        short = "https://xhslink.com/o/example"
        key = "1" * 24
        page = "https://www.xiaohongshu.com/discovery/item/" + key + "?source=share"
        stream = {"masterUrl": "https://v.example/main", "backupUrls": ["https://v.example/backup"]}
        note = {"noteId": key, "title": "一道菜", "video": {"media": {"stream": {"h264": [stream]}}}}
        def mobile():
            return response(page, state("__INITIAL_STATE__", {"noteData": {"data": {"noteData": note}}}))
        replies = [mobile(), resolver.Unavailable("network"), {"saved": True}]
        with patch.object(resolver, "get", side_effect=replies) as get:
            meta = {}
            self.assertEqual(resolver.resolve(short, metadata=meta), (False, False))
            self.assertEqual(meta["title"], "一道菜")
            self.assertEqual(get.call_args.args, ("https://v.example/backup", "video"))
        note["noteId"] = "2" * 24
        with patch.object(resolver, "get", return_value=mobile()), self.assertRaisesRegex(resolver.Unavailable, "xhs"):
            resolver.resolve(short, metadata={})
        with patch.object(resolver, "get", return_value=response("https://www.xiaohongshu.com/404/limited", "")), self.assertRaisesRegex(resolver.Unavailable, "xhs"):
            resolver.resolve(short)

    def test_bili_second_part(self):
        page = "https://www.bilibili.com/video/BV123?p=2"
        api = "https://api.bilibili.com/x/player/playurl?bvid=BV123&cid=222&qn=64&fnval=16"
        html = state("__INITIAL_STATE__", {"videoData": {"bvid": "BV123", "pages": [{"cid": 111}, {"cid": 222}]}})
        tracks = {"video": [{"baseUrl": "https://v.example/v"}], "audio": [{"baseUrl": "https://v.example/a"}]}
        result = self.run_page(page, {page: html, api: json.dumps({"code": 0, "data": {"dash": tracks}})},
                               [(api, "metadata"), ("https://v.example/v", "video"), ("https://v.example/a", "audio")])
        self.assertEqual(result, (True, False))

    def test_channels(self):
        page = "https://weixin.qq.com/sph/example"
        media = {"mediaType": 4, "url": "https://v.example/1"}
        def html():
            return state("__INITIAL_DATA__", {"objectDesc": {"media": [media]}})
        self.run_page(page, {page: html()}, [("https://v.example/1", "video")])
        media["encrypted"] = True
        with self.assertRaisesRegex(resolver.Unavailable, "restricted"):
            self.run_page(page, {page: html()}, [])

    def test_hls(self):
        page = "https://v.example/main.m3u8"
        playlist = "#EXTM3U\n0.ts\n1.ts\n#EXT-X-ENDLIST"
        result = self.run_page(page, {page: playlist}, [("https://v.example/0.ts", "video"), ("https://v.example/1.ts", "video+")])
        self.assertEqual(result, (False, True))
        for data, reason in [("#EXTM3U\n0.ts", "live"), ("#EXTM3U\n#EXT-X-KEY:METHOD=AES-128", "restricted")]:
            with self.assertRaisesRegex(resolver.Unavailable, reason):
                self.run_page(page, {page: data}, [])

    def test_player_title_match(self):
        check = importlib.util.spec_from_file_location("verify_post", path.with_name("verify_post.py"))
        verify = importlib.util.module_from_spec(check)
        check.loader.exec_module(verify)
        post = "开箱新买的便携咖啡机，今天试试手冲模式 #咖啡"
        self.assertTrue(verify.matches(post, "作者名 开箱新买的便携咖啡机，今天试试手冲模式"))
        self.assertFalse(verify.matches(post, "开箱新买的另一款户外装备 #咖啡"))
        self.assertFalse(verify.matches("咖啡 #体验", "咖啡 #体验"))
        self.assertFalse(verify.matches(post, ""))

    def test_public_extractor(self):
        page = "https://example.com/page"
        with patch.object(resolver, "get", return_value=response(page, '<video src="/movie.mp4"></video>')):
            self.assertEqual(list(resolver.extract(page)), [("https://example.com/movie.mp4", None)])


if __name__ == "__main__":
    unittest.main()
