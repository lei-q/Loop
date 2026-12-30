"""Exercise desktop and mobile continuity and conflicts against the local mock host only."""
import os
import sys
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright, expect

url = sys.argv[1].rstrip("/")
assert urlparse(url).hostname in ("localhost", "127.0.0.1")
output = os.getenv("LOOP_UX_SCREENSHOTS")


def capture(p, name):
    if output:
        p.screenshot(path=Path(output) / (name + ".png"), animations="disabled")


def start(p, path="/?mock"):
    p.goto(url + path)
    p.locator(".rail,.setup,.m-tabs").first.wait_for(timeout=15000)
    assert p.evaluate("!!window.__mockEmit")


def exercise(browser):
    errors = []
    ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    ctx.on("page", lambda page: page.on("pageerror", lambda e: errors.append(str(e))))
    ctx.set_default_timeout(5000)
    p = ctx.new_page()
    l = p.locator

    def hit(label):
        p.get_by_text(label, exact=True).first.click()

    start(p, "/?mock&first&signedIn&devices=none")
    hit("用示例体验")
    hit("试着改写示例")
    draft = p.get_by_label("本机草稿", exact=True)
    assert "早午餐" in draft.input_value()
    draft.fill("我的第一篇草稿")
    hit("保存草稿")
    expect(p.get_by_role("status").filter(has_text="已保存到本机")).to_be_visible()
    capture(p, "first")
    hit("分析已有账号")
    l(".fr-panel select").select_option("xhs")
    hit("用浏览器添加账号")
    expect(l(".sheet2").last).to_contain_text("小红书")
    p.keyboard.press("Escape")
    hit("返回选择目标")
    hit("写第一篇草稿")
    expect(draft).to_have_value("我的第一篇草稿")
    hit("进入今天")
    hit("继续本机草稿")
    expect(draft).to_have_value("我的第一篇草稿")
    hit("带入对话润色")
    expect(l("[data-loop-composer]").last).to_have_value("帮我润色以下内容，只给我草稿，不执行外部操作。\n\n我的第一篇草稿")

    mobile = ctx.new_page()
    mobile.set_viewport_size({"width": 390, "height": 844})
    start(mobile, "/mobile.html?mock")
    mobile.locator(".m-triage button").filter(has_text="手机可办").click()
    expect(mobile.get_by_text("留到电脑处理", exact=True)).to_have_count(0)
    mobile.locator(".m-triage button").filter(has_text="需电脑").click()
    mobile.get_by_text("留到电脑处理", exact=True).first.click()
    expect(mobile.get_by_text("已留给电脑 · 取消", exact=True).first).to_be_visible()
    mobile.locator(".m-triage button").first.click()
    if output:
        mobile.get_by_text("电脑「今天」可继续处理", exact=True).wait_for(state="hidden")
    capture(mobile, "mobile")
    start(p)
    l(".bookmark-link").first.click()
    p.wait_for_function("document.activeElement.matches('[data-row]')")
    hit("取消标记")
    expect(l(".bookmark-link")).to_have_count(0)
    expect(l(".lead")).to_contain_text("7 件事")
    p.evaluate("""()=>{
      const host=window.__TAURI_INTERNALS__,invoke=host.invoke;
      window.sent=[];window.webState="waiting";
      host.invoke=async(c,a)=>{
        if(c==="loop_send_draft")window.sent.push(a);
        if(c==="loop_publish_post")throw Error("Unexpected submission");
        const r=await invoke(c,a);
        if(c==="loop_today"&&window.changed)return {...r,drafts:r.drafts.map(d=>d.id===changed?{...d,text:"另一端更新的原稿"}:d)};
        if(c==="loop_browser"&&a.action.op==="list")return {...r,work:[{id:"w1",account:"a2",binding:"demo-web",platform:"xhs",handle:"@小鹿的厨房",goal:"整理近 7 天评论",state:webState,updated:Date.now(),activeMs:0,cost:0,stepCount:2,revision:1,reason:"按你指定的方式执行",lastStep:"筛选近 7 天",summary:"网页需要核对"}]};
        return r
      }
    }""")

    def count(n):
        hit("刷新")
        expect(l(".daily .lead")).to_contain_text(f"{n} 件事")
        expect(l(".rail [title=今天]")).to_contain_text(str(n))
        expect(l(".conclusion-metric.attention").last).to_contain_text(str(n))
        expect(l(".triage b").first).to_have_text(str(n))

    count(8)
    capture(p, "today")
    l(".triage button").filter(has_text="网页").click()
    expect(l("#participate")).to_contain_text("整理近 7 天评论")
    expect(l(".reply-flow")).to_have_count(0)
    p.evaluate("window.webState='held'")
    count(8)
    p.evaluate("window.webState='paused'")
    count(7)
    hit("近 7 天复盘")
    expect(l(".weekly")).to_contain_text("完成 36 次")
    capture(p, "week")
    p.keyboard.press("Escape")
    l(".triage button").filter(has_text="待回复").click()
    l(".direct-todos").filter(has_text="4 件待办").click()
    expect(l("#account-inbox [data-row]")).to_have_count(4)
    expect(l("#account-inbox")).to_be_focused()
    hit("返回 · 今天")
    expect(l(".triage [aria-pressed=true]")).to_contain_text("待回复")
    fields = l(".reply-flow textarea")
    expect(fields).to_have_count(2)
    first = fields.first
    first.fill("自己的修改")
    first.press("End")
    first.press("Enter")
    assert first.input_value().endswith("\n") and not p.evaluate("sent")
    first.evaluate("e=>window.changed=e.closest('[data-row]').dataset.row")
    first.press("Control+Enter")
    expect(l(".review-conflict")).to_contain_text("另一端更新的原稿")
    assert "自己的修改" in first.input_value() and not p.evaluate("sent")
    capture(p, "conflict")
    hit("使用最新原稿")
    expect(first).to_have_value("另一端更新的原稿")
    first.fill("复核过的修改")
    first.press("Control+Enter")
    expect(fields).to_have_count(1)
    sent, = p.evaluate("sent")
    assert sent["reviewed"]["text"] == "另一端更新的原稿" and sent["text"] == "复核过的修改"
    expect(first).not_to_be_focused()
    p.keyboard.press("Enter")
    assert len(p.evaluate("sent")) == 1
    l(".rail [title=对话]").click()
    access = l(".chat-mode[aria-label*=完全访问]").last
    access.click()
    p.keyboard.press("Escape")
    expect(access).to_have_attribute("aria-pressed", "false")
    access.click()
    capture(p, "access")
    hit("仅本话题开启")
    expect(l(".access-notice")).to_be_visible()
    hit("关闭自动批准")
    expect(l(".access-notice")).to_have_count(0)
    l(".rail [title=今天]").click()
    hit("横向对比")
    hit("相对平时")
    expect(l(".ops-score button").first).to_contain_text("17")
    hit("作品互动")
    expect(l(".ops-score button").first).to_contain_text("2,406")
    l(".ops-score button").first.click()
    expect(l(".ops-evidence")).to_contain_text("4.2 倍")
    capture(p, "ops")
    hit("加入今天做选题")
    expect(l("[data-row]:focus")).to_contain_text("周末早午餐")
    expect(l("[data-row]:focus")).to_contain_text("采集")
    assert not errors, errors
    ctx.close()
    print("PASS first draft, mobile handoff, web counts, filters, return, reply conflict, switching accounts and tool consent")


if __name__ == "__main__":
    with sync_playwright() as pw:
        b = pw.chromium.launch(channel="msedge" if sys.platform=="win32" else None)
        try:
            exercise(b)
        finally:
            b.close()
