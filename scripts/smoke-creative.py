"""Check the creative wall against a local Vite mock host."""
import sys
from playwright.sync_api import expect, sync_playwright


def run(page, base):
    page.set_default_timeout(6000)
    page.goto(base.rstrip("/") + "/?mock")
    page.locator(".rail").wait_for()
    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("Only runs in a mock host");
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      const cover = (w,h) => "data:image/svg+xml," + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'"><rect width="100%" height="100%" fill="teal"/></svg>');
      const items = [
        ["xhslink.com/o/note", "这是一篇笔记", cover(408,680)],
        ["b23.tv/video", "这是一个视频", cover(680,382)],
        ["www.bilibili.com/video/BV123", "暂时没有封面", null],
      ].map(([url,note,cover],id) => ({
        id:id+1, links:["https://"+url], note, cover, createdAt: Date.now(), feishu:true, favorite:false,
      }));
      host.invoke = async (cmd,args) => cmd === "creative_items" ? items : invoke(cmd,args);
    }""")
    page.locator('.rail [title="创意"]').click()
    wall = page.locator(".idea-wall")
    expect(wall.locator(".idea-card")).to_have_count(3)
    expect(wall.locator(".idea-art")).to_have_count(2)
    page.wait_for_function("""() => [...document.querySelectorAll('.idea-wall img')]
        .every(img => img.complete && img.naturalWidth > 0)""")
    logos = wall.locator(".idea-meta img")
    assert logos.evaluate_all("imgs => imgs.map(i => i.alt)") == ["小红书", "哔哩哔哩", "哔哩哔哩"]
    assert logos.nth(0).get_attribute("src") != logos.nth(1).get_attribute("src")
    expect(wall.locator(".idea-meta b")).to_have_count(0)
    styles = wall.locator(".idea-copy strong").evaluate_all("""titles => titles.map(t => {
        const s = getComputedStyle(t);
        return [s.fontSize,s.fontWeight,s.lineHeight];
    })""")
    assert len(styles) == 3 and all(style == styles[0] for style in styles), styles
    page.get_by_label("来源平台").select_option(label="哔哩哔哩")
    expect(wall.locator(".idea-card")).to_have_count(2)
    print("Creative wall passed", styles[0])


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        run(browser.new_page(), sys.argv[1] if len(sys.argv) > 1 else "http://localhost:5173")
        browser.close()
