"""Check the desktop alignment contract in doc/UI_SPEC.md §24 with the mock host."""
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


def run(page, url):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.emulate_media(reduced_motion="reduce")
    page.goto(url.rstrip("/") + "/?mock&sma=ready")
    page.locator("#review").wait_for()
    toggle = page.get_by_role("switch", name="图标侧边栏")
    for width in (54, 76):
        for viewport in (1280, 1920, 1100):
            page.set_viewport_size(dict(width=viewport, height=800))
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
    assert not errors, errors
    print("11 desktop views aligned with Logo at both rail widths. App bindings and return paths passed.")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        run(browser.new_page(viewport=dict(width=1280, height=800)), sys.argv[1])
        browser.close()
