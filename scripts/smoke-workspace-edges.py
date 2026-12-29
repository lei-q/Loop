"""Check desktop alignment and large-window controls in doc/UI_SPEC.md §§24–25."""
import sys
from playwright.sync_api import sync_playwright, expect


# Measure the visible title and first block, not just the shared wrapper.
ROUTES = {
    "今天": (".today-title-line", ".desk"),
    "对话": (".cl",),
    "账号": (".manager-context", ".acctlist"),
    "手机": (".manager-context", ".phtop", ".pv-list"),
    "浏览器": (".manager-context", ".web-env"),
    "App": (".manager-context", ".binding-filters", ".binding-grid"),
    "商务": (".space-heading", ".clist"),
    "运营": (".space-heading", ".ops-body"),
    "创意": (".space-heading", ".idea-wall"),
    "分发": (".bc-header", ".bc-content"),
    "设置": (".set-nav", ".set-nav h1"),
}


def visit(page, name):
    if name in ("账号", "手机", "浏览器", "App"):
        if not page.locator(".manager-head").count():
            page.locator(".rail [data-management]").click()
        page.locator(".manager-head .seg").get_by_text(name, exact=True).click()
    else:
        page.locator(".rail button").filter(has_text=name).first.click()
    page.locator(ROUTES[name][-1]).first.wait_for()


def aligned(page, name, width):
    rail = page.locator(".rail").bounding_box()
    assert rail["width"] == width and rail["x"] == 0, rail
    assert page.locator(".rail .badge").evaluate_all("""badges => badges.every(b => {
        const icon = b.parentElement.querySelector('svg').getBoundingClientRect();
        const badge = b.getBoundingClientRect();
        return badge.left > icon.x + icon.width / 2 && badge.bottom < icon.y + icon.height / 2;
    })"""), "Navigation badge covers the icon center"
    edges = [".canvas-trigger svg", "main.main", *ROUTES[name]]
    if page.locator(".return-line").count():
        edges.append(".return-line button")
    for sel in edges:
        x = page.locator(sel).first.bounding_box()["x"]
        assert abs(x - width - 16) < 1, (name, sel, x, width)
    for sel in ("main.main", ".tb-start", ".tb-tools"):
        assert page.locator(sel).evaluate("e => e.scrollWidth <= e.clientWidth + 1"), (name, sel)
    for sel, limit in [(".set-main", 960), (".bc-header,.bc-toolbar", 1440),
                       (".manager-head,.phw,.acctpage,.space-header,.ops-space,.page.daily", 1680)]:
        assert page.locator(sel).evaluate_all(
            "(rows,n)=>rows.every(row=>row.getBoundingClientRect().width<=n+1)", limit), (name,sel)


def no_frames(page):
    framed = page.locator(".return-line, .manager-head, .app-view").evaluate_all("""areas =>
      areas.flatMap(a => [a, ...a.querySelectorAll('*')]).filter(e => {
        if (!e.offsetWidth || e.ownerSVGElement) return false;
        const s = getComputedStyle(e);
        return s.boxShadow !== 'none' || ['Top','Right','Bottom','Left'].some(side =>
          parseFloat(s['border'+side+'Width']) && s['border'+side+'Color'] !== 'rgba(0, 0, 0, 0)');
      }).map(e => e.className || e.tagName)""")
    assert not framed, framed


def bindings(page, width):
    filters = page.locator(".binding-filters")
    filters.locator("button[title='微信朋友圈']").wait_for()
    filters.get_by_text("全部", exact=True).click()
    account = page.locator(".binding-accounts button[data-source=phone]").first
    account.wait_for()
    no_frames(page)
    filters.locator("button").last.press("Tab")
    expect(account).to_be_focused()
    expect(account).to_have_css("outline-style", "solid")
    expect(page.locator(".binding-links path[opacity='0.82']").first).to_be_attached()
    filters.locator("button[title='小红书']").click()
    expect(page.locator(".app-summary")).to_contain_text("小红书")
    no_frames(page)
    account.click()
    page.locator(".acctpage").wait_for()
    aligned(page, "账号", width)
    page.locator(".return-line button").click()
    expect(page.locator(".app-summary")).to_contain_text("小红书")
    aligned(page, "App", width)
    filters.locator("button[title='微信朋友圈']").click()
    expect(page.get_by_text("此 App 暂无绑定账号")).to_be_visible()
    filters.get_by_text("全部", exact=True).click()
    search = page.get_by_label("搜索管理对象")
    search.fill("没有这个应用")
    expect(page.get_by_text("暂无匹配的社媒应用")).to_be_visible()
    search.clear()
    account.wait_for()
    aligned(page, "App", width)


def dense_bindings(page):
    # Six mobile accounts share a device and four browser accounts share a profile.
    visit(page, "App")
    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("Requires the mock host");
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      host.invoke = async (cmd, args) => {
        const data = await invoke(cmd, args);
        if (cmd === 'loop_today') return {...data,
          accounts: ['xhs','wechat','zhihu','weibo','qq','bilibili'].map((platform,i) =>
            ({...data.accounts[0], platform, id:'sample-'+i, handle: i ? '账号 '+i : '很长的账号名称'.repeat(9)}))};
        if (cmd === 'loop_browser' && args?.action?.op === 'list') return {...data,
          bindings: ['xhs','weibo','douyin','channels'].map((platform,i) =>
            ({...data.bindings[0], platform, id:'test-'+i, accountId:'test-'+i, profile:0,
              standalone:true, handle:'作者 '+i, identity:'测试 '+i}))};
        return data;
      };
      window.__mockEmit('loop://changed', null);
    }""")
    for column, count in zip(("accounts", "apps", "phones"), (10, 8, 2)):
        expect(page.locator(f".binding-{column} button")).to_have_count(count)
    for w in (1920, 1280, 1100, 710):
        page.set_viewport_size(dict(width=w, height=800))
        blocks = page.locator(".binding-column").evaluate_all("""cols => cols.map(c =>
          [c.offsetWidth, ...[...c.children].map(b => b.offsetHeight)])""")
        for (width, *heights), low, high in zip(blocks, (200,152,168), (248,176,192)):
            assert low <= width <= high and set(heights) == {48}, blocks
        assert page.locator(".binding-scroll").evaluate("e=>e.scrollWidth<=e.clientWidth")
        assert page.locator(".binding-accounts button").first.evaluate("""b => {
          const name = b.querySelector("strong");
          return name.scrollWidth > name.clientWidth && b.title.includes(name.textContent);
        }""")
        filters = page.locator(".binding-filters").bounding_box()
        graph = page.locator(".binding-grid").bounding_box()
        if w >= 1280:
            assert filters["x"] + filters["width"] < graph["x"]
        else:
            assert filters["y"] + filters["height"] <= graph["y"]
    page.set_viewport_size(dict(width=1280, height=800))
    page.locator('.binding-filters button[title="小红书"]').click()
    expect(page.locator(".app-summary")).to_be_visible()
    expect(page.locator(".binding-accounts button")).to_have_count(2)
    page.locator(".binding-filters").get_by_text("全部", exact=True).click()
    expect(page.locator(".binding-accounts button")).to_have_count(10)


def check_phone(page, panel, controls, gap):
    phone = page.locator(panel + " .phone").bounding_box()
    bar = page.locator(panel + " " + controls).bounding_box()
    assert phone["height"] > 80 and abs(bar["y"] - phone["y"] - phone["height"] - gap) < 1, (phone, bar)
    assert abs(phone["x"] + phone["width"]/2 - bar["x"] - bar["width"]/2) < 1, (phone, bar)
    assert bar["y"] + bar["height"] <= page.viewport_size["height"] + 1, bar
    assert page.locator(panel + " " + controls + " button").evaluate_all(
        "buttons=>buttons.length && buttons.every(b=>b.scrollWidth<=b.clientWidth+1 && b.scrollHeight<=b.clientHeight+1)")


def check_notice(page, limit):
    notice = page.locator(".taken-bar")
    expect(notice).to_be_visible()
    box = page.locator(".comp").bounding_box()
    bar = notice.bounding_box()
    assert box["width"] <= limit + 1, box
    assert abs(box["x"] - bar["x"]) < 1 and abs(box["width"] - bar["width"]) < 1, (box,bar)
    assert notice.evaluate("e=>e.scrollWidth<=e.clientWidth+1")


def large_window_actions(page, url):
    page.goto(url.rstrip("/") + "/?mock&sma=ready&frame=windows")
    page.locator("#review").wait_for()
    visit(page, "手机")
    button = lambda name: page.get_by_role("button", name=name, exact=True)
    sizes = [(1440,900),(3440,1440),(1920,2160),(3840,2160),(2560,720)]
    for taken in (False,True):
        if taken:
            page.locator(".pc-ctl").get_by_role("button",name="接管",exact=True).click()
            expect(page.locator(".pc-ctl")).to_contain_text("交还给 Loop")
        for w,h in sizes:
            page.set_viewport_size(dict(width=w,height=h))
            check_phone(page,".pc",".pc-ctl",12)
    # Exercise the same shape update used by both video paths, including a rotation.
    page.set_viewport_size(dict(width=3440,height=1440))
    for w,h in [(1920,1080),(1080,2400)]:
        page.evaluate("""async ([w,h])=>{
            const {applyShape}=await import('/src/lib/hub.ts');
            applyShape(document.querySelector('.pc .scr'),w,h)
        }""",[w,h])
        screen = page.locator(".pc .scr").bounding_box()
        assert abs(screen["width"]/screen["height"]-w/h) < .002, screen
        check_phone(page,".pc",".pc-ctl",12)
    page.keyboard.press("Control+j")
    page.locator(".chat-drawer").wait_for()
    check_notice(page,460)
    page.keyboard.press("Escape")
    visit(page,"对话")
    draft = page.locator("[data-loop-composer]")
    draft.fill("保留草稿")
    for mode,limit in [("普通",750),("宽屏",1280)]:
        button(mode).click()
        for w,h in sizes + [(1050,900)]:
            page.set_viewport_size(dict(width=w,height=h))
            check_notice(page,limit)
            if h >= 1050:
                welcome = page.locator(".chat-welcome").bounding_box()
                bar = page.locator(".taken-bar").bounding_box()
                assert abs(bar["y"] - welcome["y"] - welcome["height"] - 24) < 1, (welcome,bar)
        page.set_viewport_size(dict(width=3440,height=1440))
        button("收起话题侧栏").click()
        button("打开话题工作区").click()
        check_notice(page,limit)
        assert abs(page.locator(".comp").bounding_box()["width"]-limit)<1
        button("收起话题工作区").click()
        button("展开话题侧栏").click()
        page.locator(".theme-trigger").click()
    page.evaluate("""()=>{
        if (!window.__mockEmit) throw Error("Requires the mock host");
        const host=window.__TAURI_INTERNALS__, invoke=host.invoke;
        let fail=true;
        host.invoke=async (cmd,args)=>{
          if (cmd==="loop_takeover" && !args.take && fail) {
            fail=false;
            throw Error("模拟交还失败");
          }
          return invoke(cmd,args);
        }
    }""")
    button("交还给 Loop").click()
    expect(page.get_by_text("模拟交还失败",exact=False).first).to_be_visible()
    check_notice(page,1280)
    button("交还给 Loop").click()
    expect(page.locator(".taken-bar")).to_have_count(0)
    expect(draft).to_have_value("保留草稿")
    page.locator(".th").filter(has_text="搜周末去哪儿").first.click()
    page.evaluate("""async ()=>{
      const [task] = await window.__TAURI_INTERNALS__.invoke("loop_errands",{threadId:"t3"});
      window.__mockEmit("loop://errand",{...task,status:"need_you",question:{text:"请检查手机登录状态"}});
    }""")
    expect(page.locator(".phone-help")).to_be_visible()
    check_notice(page,1280)
    box = page.locator(".comp").bounding_box()
    assert abs(box["y"]+box["height"]+20-page.viewport_size["height"]) < 1, box
    page.evaluate("localStorage.setItem('loop.phone-display','embedded')")
    page.reload()
    page.locator(".tb-tools [title^='展开手机']").click()
    page.locator(".dock .ph").first.click()
    pip = page.locator(".pip.embedded")
    pip.get_by_role("button",name="接管",exact=True).click()
    expect(pip).to_contain_text("交还给 Loop")
    for w,h in sizes:
        page.set_viewport_size(dict(width=w,height=h))
        check_phone(page,".pip",".ft",10)
        assert pip.locator(".ft > .row2").evaluate("r=>r.offsetHeight<=36")
    pip.get_by_role("button",name="交还给 Loop").click()
    expect(pip.get_by_role("button",name="接管",exact=True)).to_be_visible()
    page.locator(".pip-close").click()
    expect(pip).to_have_count(0)


def run(page, url):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.emulate_media(reduced_motion="reduce")
    page.goto(url.rstrip("/") + "/?mock&sma=ready")
    page.locator("#review").wait_for()
    toggle = page.get_by_role("switch", name="图标侧边栏")
    for width in (76, 54):
        for viewport, height in [(1280,800),(1920,800),(3440,1440),(1440,2160),(1100,800)]:
            page.set_viewport_size(dict(width=viewport, height=height))
            if viewport == 1100:
                page.evaluate("localStorage.setItem('loop.phone-display','embedded')")
                page.reload()
                page.locator(".tb-tools [title^='展开手机']").click()
                page.locator(".dock .ph").first.click()
                page.locator(".frame.embedded-phone").wait_for()
            for name in ROUTES:
                visit(page, name)
                aligned(page, name, width)
                if name == "App" and viewport != 1920:
                    bindings(page, width)
                if name == "手机" and viewport == 1100:
                    page.locator(".pd2").get_by_text("应用管理", exact=True).click()
                    page.locator(".apr2").first.wait_for()
                    assert page.locator(".device-apps").evaluate("e => e.scrollWidth <= e.clientWidth")
            if viewport == 1100:
                page.locator(".pip-close").click()
                expect(page.locator(".frame.embedded-phone")).to_have_count(0)
                aligned(page, "设置", width)
            page.locator(".theme-trigger").click()
        for title, selector in (("文件", ".fx-panel"), ("记忆", ".sheet2"), ("添加空间", ".sheet2")):
            page.locator(f'.rail [title="{title}"]').click()
            page.locator(selector).wait_for()
            page.keyboard.press("Escape")
            expect(page.locator(selector)).to_have_count(0)
            aligned(page, "设置", width)
        expect(toggle).to_have_attribute("aria-checked", str(width == 54).lower())
        toggle.click()
        changed = 76 if width == 54 else 54
        aligned(page, "设置", changed)
        page.reload()
        visit(page, "今天")
        aligned(page, "今天", changed)
    dense_bindings(page)
    large_window_actions(page, url)
    assert not errors, errors
    print("11 desktop views aligned with Logo at both rail widths. App bindings and return paths passed.")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        run(browser.new_page(viewport=dict(width=1280, height=800)), sys.argv[1])
        browser.close()
