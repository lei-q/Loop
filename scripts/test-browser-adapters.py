"""Offline site contract tests. No navigation to live sites, no account access."""
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1] / "src-tauri/src/browser"
SCRIPT = "(args)=>(" + (ROOT / "page.js").read_text("utf8") + "\n)(" + (ROOT / "adapters.js").read_text("utf8") + ",args)"
# platform, signed-in navigation, identity, publishing region, analytics card, result, has title field
CASES = [
    ("xhs", '<header>小红书号：demo</header>', 'demo',
     '<div class="publish-page"><input placeholder="标题"><div class=tiptap contenteditable=true></div></div>',
     'class=data-card', 'class=note-item', True),
    ("douyin", '<div class=account-info><span class=douyin-id>demo</span></div>', 'demo',
     '<div class=publish-form><input placeholder="作品标题"><textarea placeholder=描述></textarea></div>',
     'class=indicatorItem', 'class=videoItem', True),
    ("bilibili", '<div class=user-info><span class=uid>UID: 345</span></div>', '345',
     '<div class=upload-wrap><div class=video-title><input></div><textarea placeholder=简介></textarea></div>',
     'class=data-index-item', 'class=article-item', True),
    ("channels", '<span class=weui-desktop-account__id>demo</span>', 'demo',
     '<div class=post-form><input placeholder=短标题><div class=input-editor contenteditable=true></div></div>',
     'class=metrics-item', 'class=post-success', True),
    ("kuaishou", '<header><a href="/profile/demo">Account</a></header>', 'demo',
     '<div class=publish-video><input placeholder=标题><textarea placeholder=描述></textarea></div>',
     'class=overview-card', 'class=video-item', True),
    ("weibo", '<header><a href="/u/123">Account</a></header>', '123',
     '<div class=woo-composer><textarea placeholder=新鲜事></textarea></div>',
     'class=trend-card', 'role=status', False),
    ("zhihu", '<div class=AppHeader-profile><a href="/people/demo">Account</a></div>', 'demo',
     '<div class=VideoUpload><input placeholder=标题><textarea placeholder=简介></textarea></div>',
     'class=DataCard', 'class=CreatorContentItem', True),
    ("youtube", '<div id=channel-name><a href="/channel/UC123">Account</a></div>', 'UC123',
     '<ytcp-uploads-dialog><div id=title-textarea><div contenteditable=true></div></div><div id=description-textarea><div contenteditable=true></div></div></ytcp-uploads-dialog>',
     'class=metric', 'id=video-url', True),
    ("tiktok", '<a data-e2e=profile-icon href="/@test">Account</a>', 'test',
     '<div class=upload-card><div class=public-DraftEditor-content contenteditable=true></div></div>',
     'data-e2e=analytics-card', 'data-e2e=video-card', False),
    ("instagram", '<nav><a href="/demo"><img alt="profile picture">Account</a></nav>', 'demo',
     '<div role=dialog>New post<textarea placeholder="Write a caption"></textarea></div>',
     'data-testid=insights-metric', 'role=status', False),
    ("x", '<a data-testid=AppTabBar_Profile_Link href="/demo">Profile</a>', 'demo',
     '<div data-testid=tweetComposer><div data-testid=tweetTextarea_0 contenteditable=true></div></div>',
     'data-testid=metricCard', 'data-testid=toast', False),
    ("facebook", '<div role=banner><a aria-label="Your profile" href="/demo">Me</a></div>', 'demo',
     '<div role=dialog>Create post<div role=textbox contenteditable=true data-lexical-editor=true></div></div>',
     'data-testid=insight-metric', 'role=alert', False),
    ("threads", '<nav><a href="/@demo">Me</a></nav>', 'demo',
     '<div role=dialog>New thread<div role=textbox contenteditable=true></div></div>',
     'data-testid=metric', 'role=alert', False),
    ("linkedin", '<a class=global-nav__me href="/in/demo">Me</a>', 'demo',
     '<div class=share-creation-state><div class=ql-editor contenteditable=true></div></div>',
     'class=analytics-metric', 'class=share-box-success', False),
]


def test(page, site, account, identity, composer, card, result, separate):
    def run(op, expected=identity):
        return page.evaluate(SCRIPT, dict(op=op, platform=site, expected=expected, origin="https://example.test",
                                          path="/", keys=["Views", "Likes"], title="Caption", body="Post body", count=0))

    data = f'<div {card}>Views<div>12,345</div></div><div {card}>Likes<div>8</div><div>12%</div></div>'
    links = f'<div {result}><div>Caption</div><a href="/view">View</a></div>'
    if site == "youtube":
        data = f"<ytcp-channel-analytics-card>{data}</ytcp-channel-analytics-card>"
        links = f"<ytcp-video-info>{links}</ytcp-video-info>"
    stray = '<div role=chat><div id=other contenteditable=true></div></div>'
    page.set_content(account + stray + composer + data + links)
    assert run("probe")["status"] == "online", site
    assert run("fill", "another")["status"] == "mismatch", site
    assert run("metrics")["metrics"] == {"Views": "12,345"}, site
    assert run("links")["links"][0]["match"], site
    assert run("ready")["ready"], site
    filled = run("fill")
    assert filled["body"] and filled["title"], (site, filled)
    values = page.locator("input,textarea,[contenteditable=true]").evaluate_all(
        "els=>els.map(el=>el.value||el.innerText||'')")
    assert values[0] == "" and "Post body" in values[-1], (site, values)
    assert "Caption" in values[1 if separate else -1], (site, values)
    assert not run("ready")["ready"], site
    page.set_content(account + composer + composer)
    assert not run("ready").get("ready"), site
    page.set_content(account + '<div role=chat>' + composer + '</div>')
    assert run("fill")["status"] == "notComposer", site
    page.set_content(composer)
    assert run("probe")["status"] == "unknown", site
    page.set_content(account + '<a href="/login">立即登录</a>' + composer)
    assert run("ready")["status"] == "expired", site
    page.set_content(account + '<div class=captcha>Verify</div>' + composer)
    assert run("fill")["status"] == "unknown", site
    if site == "weibo":
        page.set_content('<article><header><a href="/u/123">author</a></header></article>')
        assert run("probe")["status"]=="unknown"
        page.set_content('<div class="Nav_wrap_X"><a href="/u/123"><img alt="头像"></a></div>')
        assert run("probe")["identity"]=="123"
        page.evaluate("history.replaceState(null,'','/u/123')")
        page.set_content('<button>关注</button>')
        assert run("probe")["status"]=="unknown"
        page.set_content('<button>编辑个人资料</button>')
        assert run("probe")["identity"]=="123"
        assert run("probe","456")["status"]=="mismatch"
        page.evaluate("history.replaceState(null,'','/')")
    print(site, "passed")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        page = browser.new_page()
        page.route("**/*", lambda route: route.fulfill(content_type="text/html", body="<html></html>"))
        page.goto("https://example.test/")
        for case in CASES:
            test(page, *case)
        browser.close()
