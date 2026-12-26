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
                                          path="/", keys=["Views", "Likes", "粉丝", "关注", "获赞与收藏", "微博数"], title="Caption", body="Post body", count=0))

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
    trend = f'<div {card}>Views<div class="metric-value">2,810</div><div class="trend">4%</div></div>'
    page.set_content(account + (f'<ytcp-channel-analytics-card>{trend}</ytcp-channel-analytics-card>' if site=="youtube" else trend))
    assert run("metrics")["metrics"] == {"Views":"2,810"}, site
    page.set_content(account + stray + composer + data + links)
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
    if site == "bilibili":
        creator = ('<body class="risk-captcha-adapt-pc risk-captcha-adapt cc-layout-v2">'
                   '<div class="cc-header-v2__user"><a class="cc-header-v2__avatar" '
                   'href="https://space.bilibili.com/">我的空间</a></div>')
        page.set_content(creator)
        assert run("probe","")["status"]=="needsSpace"
        page.set_content(creator.replace('com/','com/345') + '<div class=captcha>Verify</div>')
        assert run("probe","")["status"]=="challenge"
        page.set_content(creator.replace('com/','com/345'))
        assert run("probe","")["identity"]=="345"
        page.set_content(creator.replace('com/','com.example.org/345'))
        assert run("probe","")["status"]=="unknown"
        def space(op="probe",expected=""):
            return page.evaluate(SCRIPT,dict(op=op,platform=site,expected=expected,origin="https://member.bilibili.com"))
        page.goto("https://space.bilibili.com/345")
        header = ('<div class="bili-header"><div class="header-avatar-wrap">'
                  '<a class="header-entry-mini" href="//space.bilibili.com/345">头像</a></div></div>')
        info = '<div class="header-upinfo"><span class="nickname">测试作者</span></div>'
        page.set_content(info + '<span>UID: 345</span>')
        assert space()["status"]=="unknown"
        page.set_content(header + info)
        assert space()==dict(status="online",identity="345",displayName="测试作者")
        assert space(expected="456")["status"]=="mismatch"
        for op in ["ready","fill","upload","metrics","links"]:
            assert space(op,"345")["status"]=="unknown"
        page.evaluate("history.replaceState(null,'','/456')")
        page.set_content(header+info+'<header>UID: 456</header>')
        assert space()==dict(status="online",identity="345")
        page.goto("https://example.test/")
    if site == "channels":
        card = ('<div class="finder-card finder-info"><div class="finder-info-container">'
                '<h2 class="finder-nickname">测试作者</h2><div class="finder-uniq-id-wrap">视频号ID:'
                '<div><span class="finder-uniq-id">sph_345</span></div></div></div></div>')
        page.set_content(card + '<div class=changeAccount-dialog>'+card.replace("345","123")+'</div>')
        assert run("probe","")==dict(status="online",identity="sph_345",displayName="测试作者")
        assert run("probe","old")["status"]=="mismatch"
        page.set_content(card.replace("视频号ID:","视频号 ID："))
        assert run("probe","")["identity"]=="sph_345"
        page.set_content(card + card.replace("345","456"))
        assert run("probe","")["status"]=="ambiguous"
        page.set_content('<article>'+card+'</article><h2 class=finder-nickname>测试作者</h2>')
        assert run("probe","")["status"]=="unknown"
        page.set_content(card + '<button>扫码登录</button>')
        assert run("probe","")["status"]=="expired"
    if site == "weibo":
        nav = ('<a class="_alink_demo_65" href="/u/123" title="测试作者">'
               '<div class="woo-tab-item-main _tab_demo_24"><div class="woo-badge-box">'
               '<img width=24 height=24 class="_icon_demo_35 _avatar_demo_57"></div></div></a>')
        author = nav.replace('/u/123','/u/456')
        page.set_content(nav + '<article>' + author + '</article>' + composer)
        assert run("probe","")==dict(status="online",identity="123",displayName="测试作者")
        assert run("ready")["ready"]
        assert run("probe","456")["status"]=="mismatch"
        page.set_content(nav + author)
        assert run("probe","")["status"]=="ambiguous"
        page.set_content(nav.replace('/u/123','https://example.org/u/123'))
        assert run("probe","")["status"]=="unknown"
        page.set_content('<article><header><a href="/u/123">author</a></header></article>')
        assert run("probe")["status"]=="unknown"
        page.set_content('<div class="Nav_wrap_X"><a href="/u/123"><img alt="头像"></a></div>')
        assert run("probe")["identity"]=="123"
        page.evaluate("history.replaceState(null,'','/u/123')")
        stats = '<div class="ProfileHeader"><a href="/u/123/fans">粉丝 1.2万</a><a href="/u/123/follow">53 关注</a></div>'
        page.set_content(nav + stats + '<article>' + stats.replace('53','21') + '</article>')
        assert run("metrics")["metrics"] == {"粉丝":"1.2万","关注":"53"}
        page.evaluate("history.replaceState(null,'','/u/456')")
        assert run("metrics")["metrics"] == {}
        page.evaluate("history.replaceState(null,'','/u/123')")
        page.set_content('<button>关注</button>')
        assert run("probe")["status"]=="unknown"
        page.set_content('<button>编辑个人资料</button>')
        assert run("probe")["identity"]=="123"
        assert run("probe","456")["status"]=="mismatch"
        page.evaluate("history.replaceState(null,'','/')")
    if site == "xhs":
        internal = ('<div class="user-info"><a href="https://www.xiaohongshu.com/user/profile/abc123">头像</a>'
                    '<span class="user-id">abc123</span></div>')
        page.set_content(internal + composer)
        assert run("probe")["status"] == "unknown"
        assert run("fill")["status"] == "unknown"
        page.set_content(internal + account)
        assert run("probe")["identity"] == identity
        assert run("probe","abc123")["status"] == "mismatch"
        top = '<div class="d-topbar"><div class="user-info"><span class="name-box">测试小鹿</span></div></div>'
        card = ('<div class="home-card-wrapper"><div class="personal"><div class="base">'
                '<div class="account-name">测试小鹿</div><div class="others description-text">'
                '<div>小红书账号: demo</div><div>小红书账号: biography</div></div></div></div></div>')
        page.set_content(top + card + composer + data)
        assert run("probe","")==dict(status="online",identity="demo",displayName="测试小鹿")
        assert run("metrics")["metrics"]=={"Views":"12,345"}
        assert run("ready")["ready"]
        assert run("fill","different")["status"]=="mismatch"
        page.set_content(top + card.replace("账号: demo","账号：other_2"))
        assert run("probe","")["identity"]=="other_2"
        assert run("probe")["status"]=="mismatch"
        page.set_content(top + card + account.replace("demo","other"))
        assert run("probe","")["status"]=="ambiguous"
        page.set_content(top + "<article>" + card + "</article>")
        assert run("probe","")["status"]=="unknown"
        page.set_content(top + card + '<button>扫码登录</button>')
        assert run("probe","")["status"]=="expired"
        totals = ('<div class="static description-text">'
                  '<button class="relation-link"><span class="numerical">0</span><span>关注数</span></button>'
                  '<button class="relation-link"><span class="numerical">3,210</span><span>粉丝数</span></button>'
                  '<div><span class="numerical">4.5万</span><span>获赞与收藏</span></div></div>')
        overview = card.replace('<div class="others', totals+'<div class="others')
        page.set_content(top + overview + data + '<footer><a href="/login">登录</a></footer>')
        result = run("metrics")
        assert result["overview"] and result["metrics"]=={"粉丝":"3,210","关注":"0","获赞与收藏":"4.5万"},result
        assert run("metrics","other")["status"]=="mismatch"
        page.set_content(top + overview + '<div role="dialog"><a>登录</a></div>')
        assert run("metrics")["status"]=="expired"
    print(site, "passed")


def nested_editor(page, site, account, identity, composer, *_):
    def run(op, **overrides):
        args = dict(op=op, platform=site, expected=identity, origin="https://example.test",
                    path="/", title="Caption", body="Post body", count=0, media=[])
        return page.evaluate(SCRIPT, {**args, **overrides})

    def mount(mode, content, attr=""):
        page.set_content(account + f'<section id="fixture" {attr}></section>')
        page.evaluate("""([mode,html])=>{
            const host=document.getElementById('fixture');
            if(mode==='shadow')host.attachShadow({mode:'open'}).innerHTML=html;
            else {
                const f=document.createElement('iframe');
                host.append(f);
                f.contentDocument.body.innerHTML=html;
            }
        }""", [mode, content])

    for mode in ("iframe", "shadow"):
        mount(mode, composer)
        assert run("ready", expected="wrong")["status"]=="mismatch"
        assert run("ready")["ready"], (site,mode)
        run("fill")
        actual = run("verify")
        assert actual["title"] and actual["body"], (site,mode,actual)
        assert not run("ready")["ready"]
        mount(mode, composer, "role=chat")
        assert run("fill")["status"]=="notComposer"
        mount(mode, composer+'<div class=captcha>Verify</div>')
        assert run("fill")["status"]=="challenge"
        mount(mode, composer)
        page.evaluate("s=>document.body.insertAdjacentHTML('beforeend',s)",composer)
        assert run("fill")["status"]=="notComposer"
    if site=="douyin":
        page.set_content(account+composer)
        page.evaluate("""()=>document.querySelector('textarea').addEventListener('input',e=>
            setTimeout(()=>{e.target.value=''},250))""")
        run("fill")
        page.wait_for_timeout(400)
        assert not run("verify")["body"]
        page.set_content(account+composer.replace("</div>",'<input type=file accept="image/*"></div>'))
        page.locator("input[type=file]").set_input_files(dict(name="a.png", mimeType="image/png", buffer=b"img"))
        media = [dict(name="a.png",size=3)]
        assert not run("ready", count=1)["ready"]
        assert run("verify",media=media)["upload"]=="selected"
        assert run("verify",media=[dict(name="b.png",size=3)])["upload"]=="mismatch"
        for fragment, expected in [("<progress value=.4></progress>","pending"),
                                   ("<span data-upload-status=done>OK</span>","complete"),
                                   ("<div role=alert>上传失败</div>","failed")]:
            page.evaluate("""s=>{document.querySelector('.publish-form').insertAdjacentHTML('beforeend',s)}""",fragment)
            assert run("verify",media=media)["upload"]==expected
            page.evaluate("()=>document.querySelector('.publish-form').lastElementChild.remove()")


def observation(page):
    script="args=>("+ (ROOT/"observe.js").read_text("utf8")+"\n)(args)"
    page.set_content("""<section><p>曝光量 230</p><input type=search placeholder="搜索"><select aria-label="周期">
        <option>今日</option><option>近7天</option><option>发布</option></select></section>
        <p>其他内容</p><article><span role=chat>私人消息</span></article>
        <a href="/articles">阅读指南</a><a href="https://elsewhere.test/">查看更多</a>
        <div id="nested"></div><iframe></iframe>""")
    page.evaluate("""()=>{
      document.querySelector('#nested').attachShadow({mode:'open'}).innerHTML='<button>筛选</button>';
      document.querySelector('iframe').contentDocument.body.innerHTML='<button>下一页</button>';
    }""")
    def read(action=None):
        return page.evaluate(script,dict(origin="https://example.test",action=action,query="搜索早餐",research=True))
    data=read()
    by_name={r["name"]:r for r in data["items"]}
    assert by_name["阅读指南"]["op"]=="click" and by_name["查看更多"]["op"]=="read"
    assert "私人消息" not in str(data)
    assert by_name["周期"]["options"]==["今日","近7天"]
    def act(name,kind,value=""):
        return read(dict(epoch=data["epoch"],ref=by_name[name]["ref"],kind=kind,value=value))
    assert act("周期","select","近7天")["acted"]
    assert act("周期","select","发布")["stale"]
    assert act("搜索","search","无关")["blocked"]
    assert act("搜索","search","早餐")["acted"]
    assert page.locator("input").input_value()=="早餐"
    assert "其他内容" not in str(act("曝光量 230","inspect"))
    for name in ["筛选","下一页"]:
        assert act(name,"click")["acted"]
    page.evaluate("history.pushState({},'', '/changed')")
    assert act("筛选","click")["stale"]
    page.evaluate("document.querySelector('iframe').contentDocument.body.innerHTML='<header>账号: other</header>'")
    assert page.evaluate(script,dict(origin="https://example.test"))["blocked"]
    page.evaluate("history.replaceState({},'', '/')")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        page = browser.new_page()
        page.route("**/*", lambda route: route.fulfill(content_type="text/html", body="<html></html>"))
        page.goto("https://example.test/")
        for case in CASES:
            test(page, *case)
            nested_editor(page, *case)
        observation(page)
        print("All adapter, nested editor and observation checks passed")
        browser.close()
