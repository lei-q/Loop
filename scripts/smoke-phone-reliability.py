"""Exercise task receipts only on Loop's development mock. No connected phone is used."""
import sys
from playwright.sync_api import expect, sync_playwright


def verify(page, root):
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.set_default_timeout(6500)
    page.goto(root.rstrip("/") + "/?mock&sma=ready")
    page.wait_for_function("!!window.__mockEmit")
    page.evaluate("""() => {
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      window.actions = [];
      host.invoke = async (name,args) => {
        if (name === "loop_errand_stop" || name === "loop_errand_continue")
          actions.push([name, args.id]);
        if (name === "loop_errand_continue" && !window.resumed) {
          window.resumed = true;
          await new Promise(r=>window.resolveResume=r);
        }
        if (name === "loop_errands" && args.threadId==="t3" && window.current)
          return [window.current];
        return invoke(name,args);
      };
      window.emitState = async (status,details) => {
        const [task] = await invoke("loop_errands",{threadId:"t3"});
        window.current = {...task,question:null,error:null,status,...details};
        window.__mockEmit("loop://errand",window.current);
      };
    }""")
    rail = lambda label: page.locator('.rail [title="'+label+'"]').click()
    topic = lambda: page.locator(".th").filter(has_text="搜周末去哪儿").first.click()
    rail("对话")
    topic()
    card = page.get_by_test_id("task-card").first
    status = card.locator(".task-st")
    expect(status).to_have_text("等你回答")
    card.get_by_role("button", name="停止", exact=True).click()
    expect(status).to_have_text("停下了")
    expect(card).to_contain_text("你已停止这项手机任务")
    resume = card.get_by_role("button", name="接着做", exact=True)
    resume.hover()
    resume.click()
    expect(resume).to_be_disabled()
    page.evaluate("window.resolveResume()")
    expect(status).to_have_text("正在手机上做")
    page.evaluate("emitState('running',{runId:null,steps:[]})")
    expect(status).to_have_text("已排队")
    expect(card.locator(".phone-trace summary")).to_have_count(0)
    page.evaluate("emitState('paused',{})")
    expect(status).to_contain_text("交还后接着做")
    page.evaluate("emitState('failed',{error:'连续读屏失败，请检查手机读屏服务后继续。'})")
    expect(status).to_have_text("没办成")
    expect(card).to_contain_text("连续读屏失败")
    expect(card).to_contain_text("最近一步")
    for width in (1360, 960):
        page.set_viewport_size({"width":width,"height":850})
        card.locator(".phone-trace summary").click()
        assert card.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        page.locator(".theme-trigger").click()
    page.set_viewport_size({"width":1360,"height":850})
    rail("今天")
    rail("对话")
    topic()
    expect(status).to_have_text("没办成")
    page.evaluate("emitState('done',{result:'已核对目标笔记'})")
    expect(status).to_have_text("做完了")
    expect(card).to_contain_text("已核对目标笔记")
    expect(resume).to_have_count(0)
    assert page.evaluate("window.actions") == [["loop_errand_stop","err1"],["loop_errand_continue","err1"]]
    assert not errors, errors
    print("PASS phone task queue, stop, resume, takeover, failure, return and completion")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        try:
            verify(browser.new_page(viewport={"width":1360,"height":850}),sys.argv[1])
        finally:
            browser.close()
