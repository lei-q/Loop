"""Public video discovery. The desktop owns HTTP, redirects, byte budgets and all file paths."""
import base64
import io
import json
import os
import re
import sys
from html.parser import HTMLParser
from urllib.parse import parse_qs, unquote, urljoin, urlsplit


class Unavailable(Exception):
    pass


def emit(**payload):
    print(json.dumps(payload, ensure_ascii=True), flush=True)


def get(url, mode="page"):
    if urlsplit(url).scheme not in ("http", "https"):
        raise Unavailable("missing")
    emit(url=url, mode=mode)
    reply = json.loads(input())
    if "error" in reply:
        raise Unavailable(reply["error"])
    return reply


def domain(url, name):
    host = urlsplit(url).hostname or ""
    return host == name or host.endswith("." + name)


def platform(url):
    for key, domains in (
        ("douyin", ("douyin.com", "iesdouyin.com")),
        ("xhs", ("xiaohongshu.com", "xhslink.com", "rednote.com")),
        ("bili", ("bilibili.com", "b23.tv", "bilibili.tv")),
        ("channels", ("channels.weixin.qq.com", "finder.video.qq.com")),
    ):
        if any(domain(url, d) for d in domains):
            return key
    if domain(url, "weixin.qq.com") and urlsplit(url).path.startswith("/sph/"):
        return "channels"
    return "web"


def field(obj, path):
    for k in path.split("."):
        if not isinstance(obj, dict):
            return None
        obj = obj.get(k)
    return obj


def items(data):
    return data if isinstance(data, list) else []


def quality(f):
    h = int(f.get("height") or 0)
    return (h <= 720, h if h <= 720 else -h, int(f.get("bandwidth") or 0))


def xhs_note(state, url):
    key = urlsplit(url).path.rstrip("/").split("/")[-1]
    notes = field(state, "note.noteDetailMap")
    note = field(state, "noteData.data.noteData")
    if isinstance(notes, dict):
        note = field(notes.get(key), "note") or note
        if not note and len(notes) == 1 and not re.fullmatch("[a-f0-9]{24}", key):
            note = field(next(iter(notes.values())), "note")
    if not isinstance(note, dict):
        return None
    if re.fullmatch("[a-f0-9]{24}", key) and note.get("noteId") not in (key, None, ""):
        raise Unavailable("xhs")
    return note


def pairs(state, site, url):
    """Only read the current post. Never walk arbitrary recommendations or ads."""
    if not isinstance(state, dict):
        return
    if site == "xhs":
        note = xhs_note(state, url)
        streams = field(note, "video.media.stream") or {}
        for codec in ("h264", "h265", "av1"):
            formats = (f for f in items(streams.get(codec)) if isinstance(f, dict))
            for fmt in sorted(formats, key=quality, reverse=True):
                backup = fmt.get("backupUrls") or fmt.get("backup_urls")
                for src in [fmt.get("masterUrl") or fmt.get("master_url"), *items(backup)]:
                    if isinstance(src, str) and src:
                        yield src, None
    elif site == "douyin":
        match = re.search(r"/(?:video|note)/(\d+)", urlsplit(url).path)
        key = match[1] if match else parse_qs(urlsplit(url).query).get("modal_id", [""])[0]
        posts = [state.get("aweme_detail"), state.get("awemeDetail"), field(state, "aweme.detail")]
        for route in (state.get("loaderData") or {}).values():
            posts.extend(items(field(route, "videoInfoRes.item_list"))[:1])
        for post in posts:
            if not post:
                continue
            actual = post.get("aweme_id") or post.get("awemeId")
            if key and actual and str(actual) != key:
                continue
            play = field(post, "video.play_addr") or field(post, "video.playAddr") or {}
            for src in items(play.get("url_list") or play.get("urlList")):
                yield src, None
    elif site == "bili":
        data = state.get("data") or state.get("result") or {}
        if data.get("isPreview") or data.get("is_preview"):
            raise Unavailable("restricted")
        direct = items(data.get("durl"))
        if len(direct) == 1 and direct[0].get("url"):
            yield direct[0]["url"], None
        dash = data.get("dash") or {}
        def track(f):
            return f.get("baseUrl") or f.get("base_url")
        audio = [track(f) for f in items(dash.get("audio")) if track(f)]
        for f in sorted(items(dash.get("video")), key=quality, reverse=True):
            if track(f) and str(f.get("codecs", "avc")).startswith("avc"):
                yield track(f), audio[0] if audio else None
    elif site == "channels":
        for obj in (state, state.get("feed"), state.get("object"), field(state, "data.object")):
            media = field(obj, "objectDesc.media") or field(obj, "object_desc.media")
            for m in items(media):
                if m.get("decodeKey") or m.get("decode_key") or m.get("encrypted"):
                    raise Unavailable("restricted")
                if m.get("videoUrl") or (m.get("url") and m.get("mediaType") in (4, "4", "video")):
                    yield m.get("videoUrl") or m["url"], None


class Page(HTMLParser):
    def __init__(self):
        super().__init__()
        self.sources, self.frames, self.states = [], [], []
        self.in_video = False
        self.script = None

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "video":
            self.in_video = True
        if tag == "video" or (tag == "source" and self.in_video):
            self.sources.append(a.get("src") or a.get("data-src"))
        elif tag == "meta" and (a.get("property") or a.get("name")) in (
                "og:video", "og:video:url", "og:video:secure_url", "twitter:player:stream"):
            self.sources.append(a.get("content"))
        elif tag == "iframe" and a.get("src"):
            self.frames.append(a["src"])
        elif tag == "script":
            self.script = a

    def handle_endtag(self, tag):
        if tag == "video":
            self.in_video = False
        elif tag == "script":
            self.script = None

    def handle_data(self, text):
        if self.script is None:
            return
        try:
            if self.script.get("type") in ("application/ld+json", "application/json"):
                data = json.loads(text)
                self.states.append(data)
                for node in data if isinstance(data, list) else [data]:
                    if not isinstance(node, dict):
                        continue
                    for v in [node, node.get("video"), *items(node.get("@graph"))]:
                        if isinstance(v, dict) and v.get("@type") == "VideoObject":
                            self.sources.append(v.get("contentUrl"))
                            if v.get("embedUrl"):
                                self.frames.insert(0, v["embedUrl"])
            elif self.script.get("id") == "RENDER_DATA":
                self.states.append(json.loads(unquote(text)))
            else:
                for match in re.finditer(r"(?:window\.)?(?:__INITIAL_STATE__|__playinfo__|_ROUTER_DATA|__INITIAL_DATA__|__NEXT_DATA__)\s*=\s*", text):
                    raw = re.sub(r"(:\s*)undefined(?=\s*[,}])", r"\1null", text[match.end():])
                    self.states.append(json.JSONDecoder().raw_decode(raw)[0])
        except (ValueError, RecursionError):
            pass


def public_player(page, site, url):
    """Some public post pages point to a separate, site-owned player."""
    parts = urlsplit(url)
    if site == "douyin" and domain(url, "douyin.com"):
        match = re.search(r"/video/([0-9]+)", parts.path)
        key = match[1] if match else parse_qs(parts.query).get("modal_id", [""])[0]
        if re.fullmatch(r"[0-9]{10,22}", key):
            response = get("https://www.iesdouyin.com/share/video/" + key + "/", "metadata")
            share = Page()
            share.feed(base64.b64decode(response["body"]).decode("utf-8", "replace"))
            yield from candidates(share, site, url)
    if site == "bili" and domain(url, "bilibili.com"):
        for state in page.states:
            data = field(state, "videoData")
            if not isinstance(data, dict):
                continue
            bvid = str(data.get("bvid"))
            if not re.fullmatch(r"BV[0-9a-zA-Z]+", bvid):
                continue
            index = int(parse_qs(parts.query).get("p", ["1"])[0])
            pages = items(data.get("pages"))
            if pages and 1 <= index <= len(pages):
                cid = pages[index-1].get("cid")
            elif index == 1:
                cid = data.get("cid")
            else:
                raise Unavailable("missing")
            if not isinstance(cid, int):
                continue
            endpoint = f"https://api.bilibili.com/x/player/playurl?bvid={bvid}&cid={cid}&qn=64&fnval=16"
            response = get(endpoint, "metadata")
            data = json.loads(base64.b64decode(response["body"]))
            if data.get("code") == 0:
                yield from pairs(data, site, url)
            return


def candidates(page, site, url):
    for state in page.states:
        try:
            yield from pairs(state, site, url)
        except (AttributeError, TypeError, ValueError):
            continue
    for src in page.sources:
        if isinstance(src, str) and src:
            if not domain(urljoin(url, src), "player.bilibili.com"):
                yield src, None


def rendered(link, site):
    """A fresh browser context for script-rendered public posts, never a user profile."""
    from playwright.sync_api import sync_playwright
    roots = {
        "channels": ("weixin.qq.com", "res.wx.qq.com"),
        "douyin": ("douyin.com", "iesdouyin.com", "douyinstatic.com", "byteimg.com", "bytedance.com"),
        "xhs": ("xiaohongshu.com", "xhslink.com", "rednote.com", "xhscdn.com"),
        "bili": ("bilibili.com", "hdslb.com", "b23.tv"),
    }[site]

    def allowed(url):
        u = urlsplit(url)
        return (u.scheme == "https" and not u.username and not u.password and u.port in (None, 443)
                and any(domain(url, root) for root in roots))

    if not allowed(link):
        return [], "", None
    if site == "channels" and not urlsplit(link).path.startswith(("/sph/", "/finder-preview/pages/sph")):
        return [], "", None
    with sync_playwright() as p:
        for channel in ("msedge", "chrome") if os.name == "nt" else ("chrome", "msedge"):
            try:
                browser = p.chromium.launch(channel=channel, chromium_sandbox=True,
                                            args=["--mute-audio", "--disable-background-networking"])
                break
            except Exception:
                continue
        else:
            raise Unavailable("browser")
        ctx = browser.new_context(service_workers="block", accept_downloads=False)
        def handle(route):
            req = route.request
            if (req.resource_type not in ("document", "script", "stylesheet", "xhr", "fetch")
                    or not allowed(req.url)):
                return route.abort()
            try:
                # Re-check each redirect. No media downloads via the browser.
                res = route.fetch(max_redirects=0, timeout=8000)
                route.fulfill(response=res)
            except Exception:
                route.abort()
        ctx.route("**/*", handle)
        ctx.route_web_socket("**/*", lambda ws: ws.close())
        page = ctx.new_page()
        page.goto(link, wait_until="domcontentloaded", timeout=18000)
        try:
            page.wait_for_selector("img.video-player,video[src],video source[src]", state="attached", timeout=6500)
        except Exception:
            pass
        urls = page.locator("video").evaluate_all("""vs => vs.filter(v=>v.getClientRects().length)
            .slice(0,1).flatMap(v=>[v.currentSrc,v.src,...Array.from(v.querySelectorAll('source'),s=>s.src)])""")
        text, qr = "", None
        if site == "channels" and page.locator("img.video-player").count():
            body = page.locator("body").inner_text(timeout=2000)
            if "前往微信观看" in body:
                text = re.split(r"\n\d{4}年\d+月\d+日|\n可(?:扫码)?前往微信观看", body, 1)[0]
                text = text.removeprefix("视频号\n").strip()[:6000]
                code = page.locator("img.qr-code-image")
                if code.count():
                    src = code.first.get_attribute("src") or ""
                    if len(src) < 64000 and src.startswith("data:image/png;base64,"):
                        qr = src
        browser.close()
        return [url for url in urls if url.startswith(("http://", "https://"))], text, qr


def dynamic(link, site):
    if site != "web":
        urls, post, qr = rendered(link, site)
        for url in urls:
            yield url, None
        if post:
            emit(done=True, post=post, qr=qr)
            sys.exit(0)
        if site == "channels":
            raise Unavailable("channels")




def extract(url):
    # Metadata only. No user configuration, cookies, JS runtimes or external downloads.
    def offline(event, args):
        if event in ("socket.connect", "socket.getaddrinfo", "subprocess.Popen", "os.system"):
            raise PermissionError("only the host can fetch media")
    sys.addaudithook(offline)
    os.environ["YTDLP_NO_PLUGINS"] = "1"
    from yt_dlp import YoutubeDL
    from yt_dlp.networking import Response
    from yt_dlp.networking.exceptions import TransportError
    from yt_dlp.globals import plugin_dirs
    plugin_dirs.value = []

    class Public(YoutubeDL):
        def urlopen(self, req):
            if isinstance(req, str):
                link = req
            else:
                if req.method not in ("GET", "HEAD"):
                    raise TransportError("only public reads")
                link = req.url
            try:
                r = get(link, "metadata")
            except Unavailable as e:
                raise TransportError("unavailable") from e
            return Response(io.BytesIO(base64.b64decode(r["body"])), r["url"], {"Content-Type": r["mime"]})

    opts = dict(quiet=True, no_warnings=True, noprogress=True, noplaylist=True,
                playlist_items="1", skip_download=True, cachedir=False, js_runtimes={},
                retries=0, extractor_retries=0, ignore_no_formats_error=True,
                format="best[height<=720]/best/bestvideo+bestaudio")
    with Public(opts) as ydl:
        info = ydl.extract_info(url, download=False)
    if info.get("entries") is not None:
        info = next(iter(info["entries"]), None)
    if not info or info.get("is_live") or info.get("has_drm"):
        raise Unavailable("restricted")
    formats = [f for f in info.get("formats", []) if f.get("url") and not f.get("has_drm")
               and not f.get("fragments") and f.get("protocol") in ("http", "https", "m3u8_native", "m3u8")]
    audio = next((f["url"] for f in reversed(formats) if f.get("vcodec") == "none" and f.get("acodec") != "none"), None)
    for f in sorted(formats, key=lambda x: (x.get("acodec") != "none", x.get("ext")=="mp4",quality(x)), reverse=True):
        if f.get("vcodec") != "none" and (f.get("acodec") != "none" or audio):
            yield f["url"], audio if f.get("acodec") == "none" else None


def playlist(r, slot, depth=0):
    lines = [line.strip() for line in base64.b64decode(r["body"]).decode("utf-8-sig").splitlines() if line.strip()]
    if depth > 2 or not lines or lines[0] != "#EXTM3U":
        raise Unavailable("missing")
    if any(line.startswith(("#EXT-X-KEY:", "#EXT-X-SESSION-KEY:", "#EXT-X-BYTERANGE:")) for line in lines):
        raise Unavailable("restricted")
    variants = []
    for i, line in enumerate(lines[:-1]):
        if line.startswith("#EXT-X-STREAM-INF:"):
            h = re.search(r"RESOLUTION=\d+x(\d+)", line)
            variants.append((quality({"height": h[1] if h else 0}), lines[i+1], line))
    if variants:
        _, link, attrs = max(variants)
        if 'AUDIO="' in attrs:
            raise Unavailable("separate")
        playlist(get(urljoin(r["url"], link), "metadata"), slot, depth+1)
        return
    if "#EXT-X-ENDLIST" not in lines:
        raise Unavailable("live")
    count = 0
    for line in lines:
        if line.startswith("#EXT-X-MAP:"):
            line = re.search(r'URI="([^"]+)"', line)[1]
        elif line.startswith("#"):
            continue
        get(urljoin(r["url"], line), slot if not count else slot+"+")
        count += 1
    if not count:
        raise Unavailable("missing")


def resolve(link, depth=0, metadata=None):
    site = platform(link)
    failure = "missing"
    page = Page()
    try:
        r = get(link)
        link = r["url"]
        if platform(link) != "web":
            site = platform(link)
        if r.get("saved"):
            return False, False
        if r.get("hls"):
            playlist(r, "video")
            return False, True
        if site == "xhs" and urlsplit(link).path.startswith(("/404/", "/login")):
            raise Unavailable("xhs")
        page.feed(base64.b64decode(r["body"]).decode("utf-8", "replace"))
    except Unavailable as e:
        if str(e) not in ("missing", "network"):
            raise
        failure = str(e)
    if site == "xhs" and metadata is not None:
        for state in page.states:
            note = xhs_note(state, link)
            if note and isinstance(note.get("title"), str) and note["title"].strip():
                metadata["title"] = note["title"].strip()[:160]
                break
    visited = set()
    for stream in (candidates(page, site, link), public_player(page, site, link),
                   dynamic(link, site), extract(link)):
        try:
            for src, audio in stream:
                url = urljoin(link, src)
                if len(visited) >= 5:
                    break
                if url in visited:
                    continue
                visited.add(url)
                try:
                    result = get(url, "video")
                    if result.get("hls"):
                        playlist(result, "video")
                    if audio:
                        track = get(urljoin(link, audio), "audio")
                        if track.get("hls"):
                            playlist(track, "audio")
                    return bool(audio), bool(result.get("hls"))
                except Unavailable as e:
                    if str(e) in ("restricted", "live", "large"):
                        raise
                    failure = str(e)
        except Unavailable as e:
            if str(e) in ("network", "missing"):
                failure = str(e)
                continue
            if str(e) == "browser" and site != "channels":
                continue
            raise
        except Exception:
            continue
    if depth == 0:
        for src in page.frames[:2]:
            frame = urljoin(link, src)
            if any(domain(frame, host) for host in ("youtube.com","youtube-nocookie.com","player.vimeo.com","player.bilibili.com","player.youku.com")):
                return resolve(frame, 1)
    if failure == "missing" and site != "web":
        failure = site
    raise Unavailable(failure)


if __name__ == "__main__":
    link = json.loads(input())
    try:
        metadata = {}
        audio, hls = resolve(link, metadata=metadata)
        emit(done=True, audio=audio, hls=hls, **metadata)
    except Unavailable as e:
        emit(error=str(e))
    except Exception:
        emit(error="missing")
