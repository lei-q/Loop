"""Desktop SMA device state, retry and return paths in the mock host."""
import sys
from playwright.sync_api import expect, sync_playwright


def run(page, url, theme):
    page.add_init_script(f"localStorage.setItem('loop-theme', '{theme}')")
    page.goto(url.rstrip("/") + "/?mock&sma=ready")
    page.set_default_timeout(6000)
    page.locator(".rail").get_by_text("设置", exact=True).click()
    page.get_by_role("button", name="设备与云机").click()
    details = page.get_by_role("button", name="查看环境")
    details.click()
    sheet = page.locator(".sma-sheet")
    expect(sheet.locator(".sma-row")).not_to_have_count(0)
    retry = page.locator(".sma-footer").get_by_text("重新检查")
    page.evaluate("""async () => {
      const api = window.__TAURI_INTERNALS__;
      const state = await api.invoke('loop_sma_env_state');
      window.simulatePhones = phoneSetup => window.__mockEmit('loop://sma-env',
        {...state, revision: ++state.revision, doctor: true, phoneSetup});
      const call = api.invoke.bind(api);
      api.invoke = (name, args) => {
        if (name === 'loop_sma_env_check') window.rechecked = true;
        return call(name, args);
      };
    }""")

    def emit(status, error=None):
        page.evaluate("phones => window.simulatePhones(phones)", {
            "A": dict(id="A", name="测试手机", status="ready"),
            "B": dict(id="B", name="备用手机" * 10, status=status, error=error),
        })

    emit("checking")
    expect(retry).to_be_disabled()
    emit("installing")
    expect(sheet).to_contain_text("请留意手机")
    page.keyboard.press("Escape")
    expect(sheet).not_to_be_visible()
    emit("error", "手机拒绝了安装")
    expect(page.locator(".sma-inline")).to_contain_text("1 台手机需要处理")
    details.click()
    expect(sheet.get_by_role("alert")).to_contain_text("手机拒绝了安装")
    assert sheet.evaluate("s => s.scrollWidth <= s.clientWidth + 1")
    retry.hover()
    retry.click()
    assert page.evaluate("window.rechecked")
    emit("ready")
    expect(sheet).to_contain_text("2 台手机组件已就绪")
    page.evaluate("window.simulatePhones({})")
    expect(sheet).not_to_contain_text("测试手机")
    page.locator(".sma-footer").get_by_text("关闭").click()
    expect(details).to_be_visible()


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        for mode, width in (("light", 1280), ("dark", 840)):
            run(browser.new_page(viewport=dict(width=width, height=800)), sys.argv[1], mode)
        browser.close()
        print("SMA phone status, retry and return paths passed.")
