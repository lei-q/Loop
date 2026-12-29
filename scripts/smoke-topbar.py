"""Run against a local Loop preview with the mock host. No physical phones needed."""
import sys
from playwright.sync_api import sync_playwright, expect


def run(page, url):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(url.rstrip("/") + "/?mock")
    expect(page.locator(".window-controls")).to_have_count(0)
    copy = page.locator(".top-status-copy")
    button = page.locator(".top-status")
    panel = page.locator(".top-popover")
    expect(copy).to_contain_text("要哪个")
    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("Only runs with mock data");
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      window.commands = [];
      host.invoke = async (cmd,args) => {
        if (cmd.startsWith("plugin:window|")) { commands.push(cmd); return; }
        const result = await invoke(cmd,args);
        if (cmd === "loop_assigned") {
          if (window.mode === "fail") throw Error("test");
          if (window.mode === "idle") return {...result, upcoming:[], oneOffs:[]};
          if (window.mode === "long") result.oneOffs[0].question = "选哪个城市？".repeat(35);
        }
        return result;
      };
      window.change = mode => {window.mode = mode; window.__mockEmit("loop://changed", null)};
    }""")
    for width in [900, 1100, 1280, 1440, 1920]:
        page.set_viewport_size({"width": width, "height": 800})
        box = page.locator(".top-command").bounding_box()
        assert abs(box["x"] + box["width"] / 2 - width / 2) < 1
        assert button.bounding_box()["width"] == button.bounding_box()["height"] == 28
        assert page.locator(".tb-tools").evaluate("e => e.scrollWidth === e.clientWidth")
    copy.dblclick()
    assert page.evaluate("commands") == ["plugin:window|start_dragging", "plugin:window|toggle_maximize"]
    button.click()
    expect(panel).to_contain_text("要哪个")
    panel.locator("b").click()
    assert page.evaluate("commands.length") == 2
    panel.get_by_label("下一项").click()
    expect(panel).to_contain_text("养号")
    page.keyboard.press("Escape")
    expect(panel).to_have_count(0)
    expect(button).to_be_focused()
    page.locator(".rail .it").filter(has_text="账号").first.click()
    expect(page.locator(".loop")).to_have_attribute("data-page", "acct")
    button.click()
    panel.get_by_label("下一项").click()
    panel.get_by_text("查看执行过程").click()
    expect(page.locator(".drawer.trace")).to_contain_text("u1")
    page.keyboard.press("Escape")
    button.click()
    panel.get_by_text("去原对话处理").click()
    expect(page.locator(".chat-drawer")).to_contain_text("要哪个")
    expect(page.locator(".loop")).to_have_attribute("data-page", "acct")
    page.keyboard.press("Escape")
    button.click()
    page.locator(".theme-trigger").click()
    expect(panel).to_have_count(0)
    page.evaluate("change('long')")
    expect(copy).to_contain_text("选哪个城市")
    page.set_viewport_size({"width": 1280, "height": 360})
    button.click()
    assert panel.evaluate("e => e.scrollWidth === e.clientWidth && e.getBoundingClientRect().bottom <= innerHeight")
    page.evaluate("change('idle')")
    expect(panel).to_have_count(0)
    expect(copy).to_have_text("当前没有任务在执行")
    expect(button).to_have_count(0)
    copy.click()
    assert page.evaluate("commands.length") == 3
    page.evaluate("change('fail')")
    expect(copy).to_contain_text("刷新失败")
    page.evaluate("window.mode = 'normal'")
    button.click()
    expect(copy).to_contain_text("要哪个")
    page.goto(url.rstrip("/") + "/?mock&lost=A")
    expect(copy).to_contain_text("树语 已断开")
    button.click()
    expect(panel.locator(".waitback")).to_contain_text("已等")
    panel.get_by_text("查看手机").click()
    expect(page.locator(".pip")).to_contain_text("树语")
    assert not errors, errors
    print("Top bar smoke passed")


def windows_caption(page, url):
    # Use a mock window for the commands that would minimize or hide the real app.
    preview = url.rstrip("/") + "/?mock&frame=windows&sma=ready"
    page.goto(preview)
    page.locator("#review").wait_for()
    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("Only runs with mock data");
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      window.actions = [];
      window.maximized = false;
      host.invoke = async (cmd, args) => {
        if (!cmd.startsWith('plugin:window|')) return invoke(cmd, args);
        const action = cmd.split('|')[1];
        if (action === 'is_maximized') return window.maximized;
        actions.push(action);
        if (action === 'toggle_maximize') {
          window.maximized = !window.maximized;
          window.dispatchEvent(new Event('resize'));
        }
      };
    }""")
    controls = page.get_by_role("group", name="窗口控制")
    buttons = controls.get_by_role("button")
    expect(buttons).to_have_count(3)
    for width in (1280, 1440, 1920, 1100):
        page.set_viewport_size({"width": width, "height": 800})
        for i, rect in enumerate(buttons.evaluate_all("bs => bs.map(b => b.getBoundingClientRect().toJSON())")):
            assert (rect["x"], rect["y"], rect["width"], rect["height"]) == (width - (3-i)*46, 0, 46, 44)
        tools = page.locator(".tb-tools")
        assert tools.evaluate("e => e.scrollWidth === e.clientWidth && e.getBoundingClientRect().right <= innerWidth-138")
        assert page.locator(".top-command").evaluate("e => Math.abs(e.getBoundingClientRect().x+e.getBoundingClientRect().width/2-innerWidth/2)<1")
        assert page.locator(".frame").bounding_box()["y"] == 44
        page.locator(".theme-trigger").click()
    page.set_viewport_size({"width": 1280, "height": 800})
    controls.get_by_role("button", name="最大化窗口").click()
    controls.get_by_role("button", name="还原窗口").click()
    page.locator(".top-status-copy").dblclick()
    controls.get_by_role("button", name="还原窗口").press("Enter")
    controls.get_by_role("button", name="最小化窗口").click()
    close = controls.get_by_role("button", name="关闭窗口")
    close.hover()
    expect(close).to_have_css("background-color", "rgb(196, 43, 28)")
    close.click()
    assert page.evaluate("actions") == [
        "toggle_maximize", "toggle_maximize", "start_dragging", "toggle_maximize",
        "toggle_maximize", "minimize", "close",
    ]
    page.get_by_title("问 Loop", exact=True).click()
    expect(page.get_by_role("button", name="关闭对话")).to_be_visible()
    expect(controls).to_be_visible()
    for suffix in ("&first", "&first&signedIn"):
        page.goto(preview + suffix)
        page.locator(".setup").wait_for()
        expect(controls).to_be_visible()
        assert page.locator(".setup").evaluate("e => e.scrollHeight <= e.clientHeight")
        assert page.locator(".setup button:visible").first.bounding_box()["y"] >= 44
    print("Windows caption, keyboard, drag, themes and onboarding passed")


if __name__ == "__main__":
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge")
        url = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:5173"
        run(browser.new_page(), url)
        windows_caption(browser.new_page(), url)
        browser.close()
