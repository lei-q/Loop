"""Exercise a delayed chat reply and incoming progress events in the desktop mock."""
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

def test(p,url):
    p.set_default_timeout(7000)
    p.goto(url.rstrip("/")+"/?mock&sma=ready")
    p.locator('.rail [title="对话"]').click()
    expect(p.locator(".chat-welcome")).to_be_visible()
    p.evaluate("""()=>{
      const host=window.__TAURI_INTERNALS__,call=host.invoke;
      host.invoke=async(cmd,args)=>{
        if(cmd==="loop_chat"){
          window.step=patch=>window.__mockEmit("loop://chat-delta",{key:args.streamKey,delta:"",reset:false,...patch});
          await new Promise(resolve=>window.release=resolve);
        }
        return call(cmd,args)
      }
    }""")
    box=p.locator("[data-loop-composer]")
    box.fill("请拟定分步操作计划")
    box.press("Enter")
    status=p.locator(".chat-activity")
    mark=p.locator(".canvas-trigger .loop-mark")
    expect(status).to_contain_text("等待回应")
    expect(mark).to_have_attribute("data-mood","observing")
    expect(status.locator("time")).to_contain_text("秒")
    p.wait_for_function("typeof window.step==='function'")
    p.evaluate("window.step({thinking:'检查范围'})")
    expect(status).to_contain_text("正在思考")
    expect(mark).to_have_attribute("data-mood","thinking")
    expect(p.locator(".cl .lead .loop-mark")).to_have_attribute("data-mood","thinking")
    assert mark.evaluate("el=>new Set(el.getAnimations({subtree:true}).map(a=>a.effect.getTiming().duration)).size") == 2
    p.evaluate("window.step({step:'读取笔记列表'})")
    expect(status).to_contain_text("读取笔记列表")
    expect(mark).to_have_attribute("data-mood","observing")
    text="我会先检查本次需要浏览的笔记范围，确认当前账号和话题，然后打开小红书查看已指定的话题，最后整理阅读过的笔记并汇报结果。"
    p.evaluate("text=>window.step({delta:text})",text)
    expect(p.locator(".reply-prose p")).to_have_count(3)
    expect(status).to_contain_text("正在回复")
    out=Path("output/diagnostic-preview")
    out.mkdir(exist_ok=True,parents=True)
    p.screenshot(path=out/"chat-activity.png")
    p.set_viewport_size({"width":620,"height":820})
    p.locator(".theme-trigger").first.click()
    expect(status).to_be_visible()
    assert p.evaluate("document.documentElement.scrollWidth<=innerWidth")
    p.screenshot(path=out/"chat-activity-small.png")
    p.evaluate("window.release()")
    expect(status).to_have_count(0)
    expect(mark).to_have_attribute("data-mood","waiting")
    print("PASS pending, thinking, tool step, reply, paragraphs, narrow, completion")

with sync_playwright() as pw:
    b=pw.chromium.launch(channel="msedge" if sys.platform=="win32" else "chrome")
    page=b.new_page(viewport={"width":1440,"height":900})
    try:test(page,sys.argv[1])
    finally:b.close()
