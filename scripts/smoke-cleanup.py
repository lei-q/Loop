"""Settings cleanup against the development mock only. No local files are deleted."""
import sys
from playwright.sync_api import expect, sync_playwright


def check(page, url):
    page.goto(url.rstrip("/") + "/?mock")
    page.wait_for_function("!!window.__mockEmit")
    page.evaluate("""() => {
        const host = window.__TAURI_INTERNALS__, call = host.invoke;
        host.invoke = async (name, args) => {
            if (name === "loop_cleanup_open") window.opened = args;
            if (name === "loop_cleanup_scan") {
                if (window.mode === "error") throw "读取失败";
                if (window.mode === "loading") await new Promise(resolve => window.resume = resolve);
                const data = await call(name, args);
                if (window.mode === "empty") data.forEach(group => {
                    group.files = []; group.available = null; group.capacity = null;
                });
                if (window.mode === "split") data[1].volume = "other";
                return data;
            }
            return call(name, args);
        };
    }""")

    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    def refresh(mode):
        page.evaluate("mode => window.mode = mode", mode)
        page.locator(".set-ha .btn").click()

    button("设置").click()
    button("记录清理").click()
    files = page.locator(".cleanup-item input")
    search = page.get_by_role("searchbox")
    clean = button("清理所选")
    expect(files).to_have_count(4)
    expect(clean).to_be_disabled()
    expect(files.last).to_be_disabled()
    expect(page.locator(".cleanup-total")).to_contain_text("合计占所在磁盘")
    button("打开文件夹").click()
    assert page.evaluate("window.opened.folder") == "workspace"
    page.get_by_title("在文件夹中显示").first.click()
    assert page.evaluate("window.opened.id") == "computer_a32/本周运营复盘.mp4"
    search.fill("封面")
    files.first.check()
    clean.click()
    button("取消").click()
    button("常用设置").click()
    button("记录清理").click()
    expect(search).to_have_value("封面")
    expect(files.first).to_be_checked()
    clean.click()
    button("永久删除").click()
    expect(page.locator(".set-main [role=status]")).to_contain_text("1 个文件，共 7.82 MB")
    button("清空搜索").click()
    expect(files).to_have_count(3)
    page.locator(".cleanup-head input").check()
    expect(page.locator(".cleanup-actions").first).to_contain_text("已选 2 个")
    button("取消选择").click()
    refresh("split")
    expect(page.locator(".cleanup-total")).not_to_contain_text("合计占所在磁盘")
    refresh("error")
    expect(page.locator(".cleanup-error")).to_be_visible()
    for width in [1440, 760]:
        page.set_viewport_size({"width": width, "height": 850})
        refresh("loading")
        expect(button("正在统计…")).to_be_disabled()
        page.evaluate("window.resume()")
        files.first.hover()
        expect(clean).to_be_disabled()
        assert page.locator(".cleanup-files").evaluate("el => el.scrollWidth <= el.clientWidth")
        refresh("empty")
        expect(page.get_by_text("此目录暂无文件")).to_be_visible()
        expect(page.get_by_text("无法读取所在磁盘容量")).to_be_visible()
        page.locator(".theme-trigger").click()


if __name__ == "__main__":
    with sync_playwright() as p:
        browser = p.chromium.launch()
        check(browser.new_page(), sys.argv[1] if len(sys.argv) > 1 else "http://localhost:5173")
        browser.close()
