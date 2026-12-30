"""Desktop regression smoke test. Start pnpm dev and pass its URL.

Requires Python Playwright, a Chromium browser with H.264 (default msedge)
and ffmpeg. No phone, account or live app store is used.
"""
import argparse
import json
import struct
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright


def frame_source():
    # Send a portrait IDR through the real WebCodecs / shared-canvas pipeline.
    return subprocess.check_output([
        "ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=teal:s=360x800",
        "-frames:v", "1", "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
        "-f", "h264", "pipe:1",
    ])


def run(browser, url):
    window = json.loads(Path("src-tauri/tauri.conf.json").read_text(encoding="utf8"))["app"]["windows"][0]
    minimum = (window["minWidth"], window["minHeight"])
    assert minimum == (1280, 800)
    page = browser.new_page(viewport=dict(width=minimum[0], height=minimum[1]))
    page.set_default_timeout(8000)
    errors, controls = [], []
    page.on("pageerror", lambda e: errors.append(str(e)))
    packet = frame_source()

    def handle(ws):
        if "/control" in ws.url:
            ws.on_message(lambda data: controls.append(json.loads(data)))
        elif "/video/" in ws.url:
            ws.send(struct.pack(">BQ", 1, 0) + packet)
            for i in range(12):
                ws.send(struct.pack(">BQ", 2, i * 33333) + packet)

    page.route_web_socket("ws://127.0.0.1:9919/**", handle)
    page.add_init_script("localStorage.setItem('loop.dock','pinned'); localStorage.removeItem('loop.setup.skipped')")

    def visit(query):
        page.goto(url.rstrip("/") + "/?mock&ws=9919:test" + query)
        page.wait_for_selector(".setup, .rail")
        page.evaluate("""() => {
          window.calls = [];
          const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
          host.invoke = (cmd, args) => {
            calls.push([cmd, args]);
            return invoke(cmd, args);
          };
        }""")

    def click(name):
        page.get_by_role("button", name=name, exact=True).click()

    def fits(extra=""):
        page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
        selectors = "html, body, .loop, .tb, .frame, .main, .rail, .setup, .fr-grid, .fr-panel, .fr-stage"
        bad = page.evaluate("""s => [...document.querySelectorAll(s)].filter(e =>
          e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1
        ).map(e => [e.className || e.tagName, e.clientWidth, e.scrollWidth, e.clientHeight, e.scrollHeight])""",
                            selectors + extra)
        assert not bad, bad
        if page.locator(".setup").count():
            assert not page.locator(".tb,.rail,.dock").count()
            assert page.locator("h1").evaluate("e=>getComputedStyle(e).fontSize") == "24px"
            assert page.locator(".fr-panel h2").first.evaluate("e=>getComputedStyle(e).fontSize") == "20px"

    # Loop sign-in precedes phone and social-platform setup.
    welcome = page.locator(".loop-welcome")
    identifier = welcome.get_by_placeholder("13800138000 或 name@example.com")

    def register():
        welcome.get_by_text("注册 Loop 账号").wait_for()
        assert not page.locator(".first-workspace,.rail").count()
        identifier.fill("13800138000")
        assert welcome.get_by_role("button", name="发送验证码").is_disabled()
        welcome.get_by_role("checkbox").first.check()
        click("发送验证码")
        welcome.get_by_label("验证码", exact=True).fill("123456")
        welcome.locator("input[type=password]").fill("Loop!2026abc")
        click("注册并登录")

    visit("&first&registrationLoginError")
    register()
    welcome.get_by_text("登录 Loop 账号").wait_for()
    assert "账号已注册" in welcome.get_by_role("alert").inner_text()
    assert identifier.input_value() == "13800138000"

    visit("&first")
    click("注册账号")
    register()
    page.wait_for_selector(".fr-header")
    entry = page.locator(".fr-header .loop-account-entry")
    assert entry.locator(".user-face").get_attribute("aria-label") == "阿雷"
    assert entry.locator("span:not(.user-face)").inner_text() == "阿雷"

    visit("&first&keyError")
    welcome.get_by_text("登录 Loop 账号").wait_for()
    identifier.fill("13800138000")
    welcome.get_by_role("checkbox").first.check()
    password = welcome.locator("input[type=password]")
    password.fill("wrong")
    click("登录")
    welcome.get_by_role("alert").wait_for()
    assert identifier.input_value() == "13800138000"
    password.fill("Loop!2026abc")
    click("登录")
    welcome.get_by_text("AI 连接失败").wait_for()
    assert not password.count()
    click("重新连接")
    page.wait_for_selector(".fr-header")
    assert page.evaluate("calls.filter(([c]) => c === 'loop_login').length") == 2

    visit("&signedOut")
    page.locator(".rail").get_by_text("对话").click()
    composer = page.locator("[data-loop-composer]")
    composer.fill("登录后继续编辑")
    page.locator(".comp .bt-send").click()
    login = page.locator(".sheet2")
    login.get_by_placeholder("13800138000 或 name@example.com").fill("13800138000")
    login.locator("input[type=password]").fill("Loop!2026abc")
    login.get_by_role("checkbox").first.check()
    click("登录")
    login.wait_for(state="detached")
    assert composer.input_value() == "登录后继续编辑"
    page.locator(".tb .loop-account-entry").click()
    page.wait_for_selector(".bill .acct-bal")

    for state in ["none", "offline", "unauth"]:
        visit("&first&signedIn&devices=" + state)
        page.get_by_text("安排日常运营",exact=True).click()
        click("开始连接手机")
        page.wait_for_selector(".pick")
        assert page.get_by_role("button", name="连接手机", exact=True).is_disabled()
        fits()

    visit("&first&signedIn&keys=0")
    page.get_by_text("安排日常运营",exact=True).click()
    click("开始连接手机")
    for way in ["Wi-Fi", "云手机", "USB 数据线"]:
        click(way)
        fits()
    click("连接手机")
    page.wait_for_selector(".fr-stage .navbar")
    page.wait_for_function("document.querySelector('.fr-stage canvas')?.height === 800")
    assert not page.locator(".app-marks [aria-pressed=true]").count()
    assert not page.evaluate("calls.some(([cmd]) => ['loop_phone_apps','loop_login_apps','loop_social_app'].includes(cmd))")
    for width, height in [minimum, (1440, 900), (1920, 1080), (3440, 1440), (1440, 2160), (1600, 800), minimum]:
        page.set_viewport_size(dict(width=width, height=height))
        fits()
        rect = page.locator(".fr-stage canvas").bounding_box()
        assert rect["x"] > width / 2 and abs(rect["width"] / rect["height"] - 0.45) < 0.002
        phone = page.locator(".fr-stage .phone").bounding_box()
        nav = page.locator(".fr-stage .navbar").bounding_box()
        assert abs(nav["y"] - phone["y"] - phone["height"] - 12) < 1, (phone, nav)
    page.locator(".fr-stage canvas").click()
    page.get_by_title("主页", exact=True).click()
    click("小红书")
    click("打开小红书")
    assert any(m["t"] == "touch" and abs(m["x"] - .5) < .01 and abs(m["y"] - .5) < .01 for m in controls)
    assert any(m["t"] == "key" and m["code"] == 3 for m in controls)
    click("抖音")
    click("去商店安装")
    assert page.get_by_role("button", name="下一步").is_disabled()
    page.get_by_text("已打开抖音", exact=False).wait_for()
    assert page.evaluate("calls.some(([c,a]) => c==='loop_social_app' && a.action==='open' && a.platform==='douyin')")
    page.get_by_label("账号名", exact=True).fill("@test")
    click("下一步")
    fits()
    click("确认接入")
    page.wait_for_selector(".management")
    page.wait_for_function("calls.some(([c,a]) => c==='loop_takeover' && !a.take && a.temporary)")
    fits()

    visit("&first&signedIn&noStore")
    page.get_by_text("安排日常运营",exact=True).click()
    click("开始连接手机")
    click("连接手机")
    click("抖音")
    click("去商店安装")
    page.get_by_text("无法打开应用商店", exact=False).wait_for()
    fits()
    page.evaluate("""() => {
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      let attempts = 0;
      host.invoke = async (cmd, args) => {
        if (cmd === 'plugin:dialog|open') return 'test.apk';
        if (cmd === 'loop_install_apk') { attempts++; return 'Success'; }
        if (cmd === 'loop_social_app' && args.action === 'check') return attempts === 2;
        return invoke(cmd, args);
      };
    }""")
    click("安装本地 APK")
    page.get_by_text("未检测到抖音", exact=False).wait_for()
    assert page.get_by_label("账号名", exact=True).is_disabled()
    click("安装本地 APK")
    page.get_by_text("已打开抖音", exact=False).wait_for()
    assert page.get_by_label("账号名", exact=True).is_enabled()
    page.evaluate("window.__mockEmit('loop://takeover',{phoneId:'P1', holder:{client:{id:'remote'}}})")
    page.get_by_text("重新接管").wait_for()
    assert not page.locator(".fr-stage .navbar").count()
    click("重新接管")
    click("更换手机")
    click("使用已有手机")
    page.wait_for_selector(".fr-stage .navbar")
    fits()

    visit("")
    assert not page.locator(".rail").get_by_text("账单").count()
    page.locator(".rail").get_by_text("设置").click()
    click("账号与用量")
    for tab in ["投入与产出", "AI 用量", "账号与模型", "云手机", "预算与提醒"]:
        click(tab)
        fits()
    page.evaluate("""window.__mockEmit('loop://account', {
        loggedIn:true, username:'test', displayName:'测试', key:'ok', outOfCredits:true
    })""")
    for _ in range(2):
        click("个人与界面")
        click("积分不足 · 去充值")
        page.locator(".bill .acct-bal").wait_for()
    click("积分记录")
    click("充值")
    page.get_by_text("充值积分", exact=True).wait_for()

    visit("")
    for name in ["今天", "对话", "账号", "运营", "分发", "设置"]:
        page.locator(".rail").get_by_text(name).first.click()
        page.wait_for_selector(".main > *")
        if name == "今天":
            page.locator(".brief-sub").get_by_text("任务与记录").click()
            page.wait_for_selector("#progress")
        elif name == "账号":
            click("添加账号")
            sheet = page.locator(".sheet2")
            sheet.get_by_role("button", name="酷安", exact=True).click()
            sheet.get_by_text("酷安 已安装").wait_for()
            sheet.get_by_placeholder("@账号名", exact=True).fill("@cool")
            sheet.get_by_placeholder("人设名字").fill("测试人设")
            page.mouse.click(4, 4)
            assert sheet.get_by_placeholder("@账号名", exact=True).input_value() == "@cool"
            assert sheet.get_by_placeholder("人设名字").input_value() == "测试人设"
            click("重新扫描")
            sheet.get_by_role("button", name="酷安", pressed=True).wait_for()
            sheet.get_by_role("button", name="添加", exact=True).click()
            sheet.wait_for(state="detached")
            assert page.evaluate("calls.some(([c,a]) => c==='loop_add_account' && a.platform==='app:com.coolapk.market' && a.handle==='@cool')")
            # Restore the baseline account count for subsequent workspace layout checks.
            visit("")
            page.locator(".rail").get_by_text("账号").first.click()
            click("添加账号")
            sheet.locator(".pick .pk").nth(1).click()
            sheet.get_by_role("button", name="QQ", exact=True).click()
            sheet.get_by_text("QQ 已安装").wait_for()
            assert not sheet.get_by_role("button", name="酷安", exact=True).count()
            assert page.evaluate("calls.some(([c,a]) => c==='loop_social_app' && a.phoneId==='B' && a.platform==='qq')")
            click("全部应用与平台")
            sheet.get_by_label("搜索应用或输入包名").fill("community")
            sheet.locator(".login-results button").click()
            sheet.get_by_text("org.example.community 已安装").wait_for()
            click("取消")
            page.evaluate("""() => {
              const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
              host.invoke = (cmd, args) => {
                if (cmd !== 'loop_login_apps') return invoke(cmd, args);
                host.invoke = invoke;
                return Promise.reject('offline');
              };
            }""")
            click("添加账号")
            sheet.get_by_text("扫描失败", exact=False).wait_for()
            click("全部应用与平台")
            sheet.get_by_label("搜索应用或输入包名").fill("org.example.other")
            click("检查应用 org.example.other")
            sheet.get_by_text("手机上还没有org.example.other").wait_for()
            click("重新扫描")
            sheet.get_by_role("button", name="酷安", exact=True).wait_for()
            click("取消")
            click("添加账号")
            click("打开手机画面")
            page.wait_for_selector(".fr-stage .navbar")
            fits(", .sbox, .sbd")
            click("取消")
            page.locator(".manager-head").get_by_role("button", name="手机", exact=True).click()
            page.wait_for_selector(".pc-ctl")
            fits(", .pc")
        elif name == "运营":
            page.wait_for_selector(".ops-nav")
            for tab in page.locator(".ops-nav button").all():
                tab.click()
                page.wait_for_timeout(150)
                fits(", .ops-body")
        elif name == "设置":
            nav = page.locator(".set-nav")
            assert nav.get_by_text("自动执行与授权", exact=True).count() == 0
            nav.get_by_text("模型与连接", exact=True).click()
            page.locator(".set-main").get_by_text("自定义模型", exact=True).wait_for()
            # The model list has its own scroll area. Its last section must be reachable
            # without scrolling the window or clipping the settings navigation.
            settings = page.locator(".set-main")
            last = settings.locator(".codex-runtime")
            last.wait_for()
            last.scroll_into_view_if_needed()
            assert settings.evaluate("""e => {
              const box=e.getBoundingClientRect(), end=e.querySelector('.codex-runtime').getBoundingClientRect();
              return e.scrollWidth<=e.clientWidth+1 && end.bottom<=box.bottom+1 && end.top>=box.top-1;
            }""")
            fits()
            click("空闲检查手机流程")
            fits(", .set-main")
        fits()
    assert not errors, errors
    print("Desktop setup, installation, phone controls and workspace layouts passed.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    parser.add_argument("--channel", default="msedge")
    args = parser.parse_args()
    with sync_playwright() as pw:
        run(pw.chromium.launch(channel=args.channel), args.url)
