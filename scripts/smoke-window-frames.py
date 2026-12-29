"""Run with python scripts/smoke-window-frames.py http://localhost:5173 against Vite."""
import json
import re
import sys
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


def frame_policy():
    root = Path(__file__).resolve().parents[1]
    tauri = root / "src-tauri"
    config = json.loads((tauri / "tauri.conf.json").read_text("utf-8"))
    for window in config["app"]["windows"]:
        assert window["decorations"] is False and window["hiddenTitle"]
    cap = json.loads((tauri / "capabilities/login-bar.json").read_text("utf-8"))
    assert cap["webviews"] == ["login-bar"] and not cap.get("remote") and not cap.get("windows")
    # New desktop surfaces must explicitly opt into the window policy.
    for directory in (root / "src", root / "spaces", tauri / "src"):
        for path in directory.rglob("*"):
            if path.suffix not in {".ts", ".tsx", ".rs"}:
                continue
            source = path.read_text("utf-8")
            for match in re.finditer(r"new (?:Webview)?Window\s*\(", source):
                options = source[match.end():].split(");", 1)[0]
                assert re.search(r"\.\.\.(?:documentFrame|frameless)\b", options), path
            if re.search(r"\b(?:Webview)?WindowBuilder::(?:new|from_config)\(", source):
                assert path == tauri / "src/window_frame.rs" and ".decorations(false)" in source, path


def creation(browser, base, mac):
    page = browser.new_page()
    if mac:
        page.add_init_script("Object.defineProperty(navigator, 'platform', {value:'MacIntel'})")
    page.goto(base + "/?mock")
    page.locator(".rail").wait_for()
    result = page.evaluate("""async () => {
      if (!window.__mockEmit) throw Error("mock only");
      window.isTauri = true;
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      let options;
      host.invoke = async (cmd, args) => {
        if (cmd === "plugin:window|get_all_windows") return [];
        if (cmd === "plugin:window|current_monitor") return null;
        if (cmd === "plugin:webview|create_webview_window") { options = args.options; return; }
        return invoke(cmd, args);
      };
      const {openReader} = await import("/src/loop/creativeBridge.ts");
      const ok = await openReader(33);
      return {ok, options};
    }""")
    options = result["options"]
    assert result["ok"] and options["visible"] is False
    assert options["decorations"] is mac
    if mac:
        assert options["hiddenTitle"] and options["titleBarStyle"] == "overlay"
    page.close()


def surface(browser, base, login=False, mac=False):
    page = browser.new_page(viewport={"width": 460 if login else 788, "height": 44 if login else 520})
    page.set_default_timeout(6000)
    if mac:
        page.add_init_script("Object.defineProperty(navigator, 'platform', {value:'MacIntel'})")
    page.add_init_script("""
      const login = LOGIN;
      const label = login ? 'login' : 'reader-33';
      window.isTauri = true;
      window.calls = [];
      localStorage.setItem('loop-theme', 'light');
      window.__TAURI_INTERNALS__ = {
        metadata:{currentWindow:{label},currentWebview:{label:login?'login-bar':label}},
        invoke:async (cmd,args) => {
          const action = cmd.split('|')[1];
          if (cmd === 'creative_items') {
            if (!window.loaded) return [];
            return [{id:33,links:['https://example.org/a','https://example.org/b'],note:'Memo'}];
          }
          if (cmd === 'creative_read') return {content:{author:'Writer',kind:'Post',title:'Article',
            blocks:[{kind:'unstyled',text:'Independent reader with multiple links and translation.'}]},total:0};
          if (action === 'is_maximized') return !!window.maximized;
          if (action === 'toggle_maximize') {
            window.maximized = !window.maximized;
            dispatchEvent(new Event('resize'));
          }
          if (['minimize','toggle_maximize','start_dragging','close'].includes(action)) calls.push(action);
        }
      };
    """.replace("LOGIN", json.dumps(login)))
    page.goto(base + "/index.html")
    return page


def check_buttons(page, count):
    expect(page.locator(".window-controls button")).to_have_count(count)
    box = page.locator(".window-controls").bounding_box()
    assert box["y"] == 0 and box["width"] == count * 46
    assert box["x"] + box["width"] == page.viewport_size["width"]
    assert box["height"] == min(page.viewport_size["height"], 44)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


def dark_theme(page):
    expect(page.locator(".loop.light")).to_have_count(1)
    page.evaluate("""() => {
      localStorage.setItem('loop-theme', 'dark');
      dispatchEvent(new StorageEvent('storage',{key:'loop-theme', newValue:'dark'}));
    }""")
    expect(page.locator(".loop.dark")).to_have_count(1)


def reader(browser, base, mac=False):
    page = surface(browser, base, mac=mac)
    expect(page.get_by_role("alert")).to_contain_text("已移除")
    if not mac:
        check_buttons(page, 3)
    page.evaluate("window.loaded=true")
    page.get_by_role("button", name="重试").click()
    expect(page.locator(".reading-text")).to_contain_text("Independent reader")
    for width in [980, 810, 788, 680, 535, 450, 428, 788]:
        if width == 535:
            dark_theme(page)
        page.set_viewport_size({"width":width, "height":260 if width == 450 else 520})
        if mac:
            expect(page.locator(".window-controls")).to_have_count(0)
            assert page.locator(".reading-brand").bounding_box()["x"] >= 80
        else:
            check_buttons(page, 3)
        assert page.locator(".reader-bar").evaluate("""bar=>{
          const controls = bar.querySelector('.window-controls')?.getBoundingClientRect();
          return bar.scrollWidth<=bar.clientWidth && [...bar.querySelectorAll('select,.seg button,.reader-actions button')].every(el=>{
            const r = el.getBoundingClientRect();
            return r.right<=innerWidth && (!controls || r.top>=controls.bottom || r.right<=controls.left);
          })
        }""")
    page.get_by_text("想法与封面").click()
    expect(page.locator(".reading-notes")).to_be_visible()
    page.keyboard.press("Escape")
    expect(page.locator(".reading-notes")).not_to_be_visible()
    expect(page.locator(".reading-text")).to_be_visible()
    assert page.evaluate("calls") == []
    if not mac:
        page.locator(".reading-brand").dblclick()
        page.get_by_label("还原窗口").click()
        page.get_by_label("最小化窗口").click()
        page.get_by_label("关闭", exact=True).press("Enter")
        assert page.evaluate("calls") == ["start_dragging","toggle_maximize","toggle_maximize","minimize","close"]
    page.close()


def login(browser, base):
    page = surface(browser, base, login=True)
    check_buttons(page, 2)
    dark_theme(page)
    page.set_viewport_size({"width":440, "height":43})
    check_buttons(page, 2)
    assert page.evaluate("document.body.scrollHeight <= innerHeight")
    page.locator(".login-window-bar span").dblclick()
    page.get_by_label("最小化窗口").click()
    page.get_by_label("关闭", exact=True).click()
    assert page.evaluate("calls") == ["start_dragging","minimize","close"]
    page.close()


if __name__ == "__main__":
    base = (sys.argv[1] if len(sys.argv)>1 else "http://localhost:5173").rstrip("/")
    frame_policy()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        for mac in (False, True):
            creation(browser, base, mac)
            reader(browser, base, mac)
        login(browser, base)
        browser.close()
    print("Desktop creation, reader recovery, caption placement and login passed")
