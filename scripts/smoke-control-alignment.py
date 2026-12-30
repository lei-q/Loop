"""Measure account icon buttons and conversation insets against the local mock UI."""
import sys
from urllib.parse import urlparse
from playwright.sync_api import expect, sync_playwright


def check_icons(buttons):
    assert buttons.count()
    for button in buttons.all():
        expect(button).to_have_css("border-radius", "7px")
        box = button.bounding_box()
        icon = button.locator("svg").bounding_box()
        assert box["width"] == box["height"] == 28, box
        for axis, dimension in (("x", "width"), ("y", "height")):
            assert abs(icon[axis] + icon[dimension] / 2 - box[axis] - 14) < 1, (box, icon)


def account(page):
    page.evaluate("""() => {
        if (!window.__mockEmit) throw Error("Mock only");
        const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
        window.attempts = [];
        host.invoke = async (cmd, args) => {
            if (cmd === "loop_refresh_account_profile") {
                attempts.push(args.accountId);
                if (attempts.length === 1) await new Promise((_, reject) => window.failRefresh = reject);
                return "mock-update";
            }
            const result = await invoke(cmd, args);
            if (window.longName && cmd === "loop_today") {
                return {...result, accounts:result.accounts.map(a=>({...a,handle:longName}))};
            }
            return result;
        };
    }""")
    page.locator(".rail [title=账号]").click()
    refresh = page.get_by_role("button", name="更新平台头像和简介")
    expect(refresh).to_be_visible()
    active = page.locator(".acctpage [data-active-id]").get_attribute("data-active-id")
    original = refresh.bounding_box()
    refresh.hover()
    check_icons(refresh)
    title = page.locator(".account-title h2").bounding_box()
    assert abs(original["x"] - title["x"] - title["width"] - 8) < 1
    assert abs(original["y"] + 14 - title["y"] - title["height"]/2) < 1
    refresh.press("Enter")
    expect(refresh).to_be_disabled()
    assert refresh.bounding_box() == original
    page.evaluate("failRefresh('资料更新失败')")
    expect(page.locator(".toast")).to_contain_text("资料更新失败")
    expect(refresh).to_be_enabled()
    refresh.click()
    expect(page.locator(".toast")).to_contain_text("已开始更新账号资料")
    assert page.evaluate("attempts") == [active, active]
    page.locator(".account-title .rn").click()
    page.locator(".account-title input").press("Escape")
    assert refresh.bounding_box() == original
    page.evaluate("""() => {
        window.longName="小红书号：" + "1234567890".repeat(4);
        __mockEmit("loop://changed", null);
    }""")
    expect(page.locator(".account-title h2")).to_have_text(page.evaluate("longName"))
    page.set_viewport_size({"width": 880, "height": 760})
    check_icons(refresh)
    assert page.locator(".account-heading").evaluate("""el => {
      const avatar=el.querySelector('.avatar-pick').getBoundingClientRect();
      const title=el.querySelector('.account-title').getBoundingClientRect();
      return avatar.right < title.left && el.scrollWidth <= el.clientWidth + 1;
    }""")
    assert page.locator(".acctlist").evaluate("e=>e.scrollWidth<=e.clientWidth+1")


def conversation(page):
    page.locator(".rail [title=对话]").click()
    left = page.locator(".cl")
    expect(left.locator(".thread-search")).to_be_visible()
    for width in (1440, 1100, 880, 620):
        page.set_viewport_size({"width":width, "height":760})
        check_icons(left.locator(".thread-sidebar-toggle, .folder-action, .thread-more"))
        assert left.evaluate("""el => {
            const box = s => el.querySelector(s).getBoundingClientRect();
            const lead = box('.lead .ava'), tools = box('.topic-tools .btn');
            const view = box('.thread-switch'), search = box('.thread-search');
            const same = (a,b) => Math.abs(a-b)<1;
            const inset = search.left - el.getBoundingClientRect().left;
            const widths = [...el.querySelectorAll('.thread-switch button')].map(b=>b.clientWidth);
            return (inset===12 || inset===8) && same(tools.left,search.left) &&
              (!lead.width || (same(lead.left,search.left) && box('.t2').height<=19)) &&
              same(box('.folder-head').left,search.left) && same(view.left,search.left) &&
              same(view.right,search.right) && same(box('.thread-sidebar-toggle').right,search.right) &&
              same(view.height,32) && same(search.height,32) && same(search.top-view.bottom,8) &&
              Math.max(...widths)-Math.min(...widths)<=1 &&
              [...el.querySelectorAll('button')].every(b=>b.scrollWidth<=b.clientWidth+1);
        }"""), width
    search = left.get_by_label("搜索话题")
    before = search.bounding_box()
    left.locator(".cl-list").evaluate("e=>e.scrollTop=e.scrollHeight")
    assert search.bounding_box() == before
    search.fill("不匹配的项目")
    expect(left.locator(".thread-empty")).to_contain_text("没有匹配")
    page.get_by_role("button", name="收起话题侧栏").click()
    expect(left).not_to_be_visible()
    page.get_by_role("button", name="展开话题侧栏").click()
    expect(search).to_have_value("不匹配的项目")
    left.get_by_text("清除搜索").click()
    expect(left.locator(".folder-head").first).to_be_visible()


if __name__ == "__main__":
    base = sys.argv[1].rstrip("/")
    assert urlparse(base).hostname in ("localhost", "127.0.0.1")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        for theme, rail in (("dark", "compact"), ("light", "expanded")):
            page = browser.new_page(viewport={"width":1440,"height":900}, reduced_motion="reduce")
            page.add_init_script(f"""localStorage.setItem("loop-theme","{theme}");
                                    localStorage.setItem("loop.rail","{rail}");""")
            page.goto(base + "/?mock&sma=ready")
            page.locator("#review").wait_for()
            account(page)
            conversation(page)
            page.close()
            print("PASS", theme, rail, "icon geometry, retry, long names and sidebar alignment")
        browser.close()
