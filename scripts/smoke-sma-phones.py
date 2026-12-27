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
    card = page.locator(".sma-inline")
    # Ready mock intentionally returns doctor=false.
    expect(card.locator(".up")).to_have_text("运行环境已就绪")
    details.click()
    sheet = page.locator(".sma-sheet")
    expect(sheet.locator(".sma-row")).not_to_have_count(0)
    expect(sheet.locator(".adb-err")).to_have_count(0)
    expect(sheet).not_to_contain_text("Doctor")
    retry = page.locator(".sma-footer").get_by_text("重新检查")
    page.evaluate("""async () => {
      const api = window.__TAURI_INTERNALS__;
      const state = await api.invoke('loop_sma_env_state');
      window.simulateSma = change => window.__mockEmit('loop://sma-env',
        {...state, revision: ++state.revision, doctor: false, ...change});
      window.simulatePhones = phoneSetup => window.simulateSma({phoneSetup});
      const call = api.invoke.bind(api);
      api.invoke = (name, args) => {
        if (name === 'loop_sma_env_check') window.rechecked = true;
        if (name === 'loop_sma_env_install') {
          window.simulateSma({phase:'installing', stage:'java', ready:false});
          return Promise.resolve();
        }
        if (name === 'loop_sma_env_cancel') {
          window.simulateSma({phase:'cancelled', ready:false});
          return Promise.resolve();
        }
        return call(name, args);
      };
    }""")

    # ADB can finish downloading after the first SMA scan. Retry without a click.
    page.evaluate("""() => {
      window.__mockEmit('loop://adb', {phase:'downloading'});
      window.simulateSma({phase:'done', ready:false, tools:{}});
    }""")
    expect(sheet).to_contain_text("运行环境尚未就绪")
    page.evaluate("window.__mockEmit('loop://adb', {phase:'found'})")
    page.wait_for_function("window.rechecked === true")
    page.evaluate("window.rechecked = false; window.simulateSma({})")
    expect(sheet).to_contain_text("运行环境已就绪")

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
    expect(sheet.locator(".adb-err")).to_have_count(0)
    page.evaluate("window.simulatePhones({})")
    expect(sheet).not_to_contain_text("测试手机")
    page.evaluate("window.simulateSma({phase:'error', stage:'plugin', ready:false, error:'内置 SMA 脚本清单与 LOOP 版本不符'})")
    expect(sheet.get_by_role("alert")).to_contain_text("版本不符")
    expect(sheet.locator(".sma-row")).to_have_count(0)
    page.get_by_role("button", name="重试自动安装").click()
    expect(sheet).to_contain_text("安装 JDK")
    page.get_by_role("button", name="取消安装").click()
    expect(sheet).to_contain_text("已取消安装")
    page.get_by_role("button", name="重试自动安装").click()
    page.get_by_role("button", name="后台继续").click()
    expect(card).to_contain_text("安装 JDK")
    page.evaluate("window.simulateSma({phase:'',stage:'missing',ready:false})")
    expect(card).to_contain_text("SMA 未安装")
    details.click()
    page.get_by_role("button", name="安装 SMA 插件并准备环境").click()
    page.evaluate("window.simulateSma({})")
    page.locator(".sma-footer").get_by_text("关闭").click()
    expect(details).to_be_visible()
    for stage, status in [("disabled", "已停用"), ("approval", "等待运行授权")]:
        page.evaluate("stage=>window.simulateSma({phase:'',stage,ready:false})", stage)
        expect(card).to_contain_text(status)
        card.get_by_text("管理插件").click()
        expect(page.locator(".set-nav [aria-current=page]")).to_have_text("插件")
        page.get_by_role("button", name="设备与云机").click()
        expect(card).to_contain_text(status)


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        for mode, width in (("light", 1280), ("dark", 840)):
            run(browser.new_page(viewport=dict(width=width, height=800)), sys.argv[1], mode)
        browser.close()
        print("SMA phone status, retry and return paths passed.")
