"""Desktop canvas interactions, using only local mock data and synthetic ASR results."""
import sys
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright, expect


def run(p, base, theme="dark"):
    errors = []
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.set_default_timeout(5500)
    l = p.locator
    p.goto(base.rstrip("/") + "/?mock")
    l(".canvas-trigger").wait_for(timeout=15000)
    assert p.evaluate("!!window.__mockEmit")
    if not l(f".loop.{theme}").count():
        l(".theme-trigger").click()
    expect(l(f".loop.{theme}")).to_be_visible()
    print(f"PASS 桌面主题 {theme}")

    def menu(title):
        l(".canvas-trigger").click()
        l(".canvas-pop button").filter(has_text=title).first.click()

    def drag(target, x, y):
        target.hover()
        p.mouse.down()
        p.mouse.move(x, y, steps=16)
        p.mouse.up()

    def job(status, name="follow"):
        # A phone job without a run ID is still queued and must not open the panel.
        p.evaluate("""([status,id])=>window.__mockEmit('loop://errand',
          {id,threadId:'demo',goal:'跟随测试',status,phoneId:'C',runId:'run-'+id,steps:[]})""", [status, name])

    menu("生命体")
    orb = l(".desk-orb")
    orb.click(button="right")
    expect(orb.locator(".life")).to_have_attribute("data-phase", "sleep")
    orb.click(button="right")
    drag(orb, 540, 510)
    expect(l("[data-panel=orb]")).to_have_count(1)
    assert abs(orb.bounding_box()["x"] - 486) < 3
    orb.click()
    l('[aria-label="展开侧边栏"]').click()
    side = l("[data-panel=sidebar]")
    box = side.locator("textarea")
    box.fill("同步草稿")
    side.locator('[aria-label="独立打开此面板"]').click()
    chat = l("[data-panel=chat]")
    expect(chat.locator("textarea")).to_have_value("同步草稿")
    chat.locator("textarea").fill("另一端修改")
    expect(box).to_have_value("另一端修改")
    chat.locator('[aria-label="关闭"]').click()
    box.fill("")
    side.locator(".desk-mark").click()
    orb.dblclick()
    expect(side).to_be_visible()
    expect(l("[data-panel=todo]")).to_have_count(0)
    print("PASS 形态切换、休眠、跨窗草稿")

    p.evaluate("""()=>{window.SpeechRecognition=class {
        start(){window.mic=this}
        abort(){window.mic=null;this.onend()}
    };window.say=text=>{
        const r=window.mic;window.mic=null;
        r.onspeechstart();r.onspeechend();
        r.onresult({results:[{isFinal:true,0:{transcript:text}}]});r.onend()
    }}""")

    def say(text):
        p.wait_for_function("!!window.mic")
        p.evaluate("t=>say(t)", text)

    side.locator('[aria-label^="语音输入"]').click()
    say("语音草稿")
    expect(box).to_have_value("语音草稿")
    box.fill("")
    side.locator('[aria-label="形态与窗口"]').click()
    side.get_by_text("开启免手动聆听", exact=True).click()
    say("无关对话")
    p.wait_for_function("!!window.mic")
    assert not p.evaluate("!!window.__lastChat")
    p.evaluate("""()=>{const r=window.mic;window.mic=null;
        r.onresult({results:[{isFinal:true,0:{transcript:'Loop，向上滑一次，发送'}},
            {isFinal:false,0:{transcript:'，等等'}}]});r.onend()}""")
    expect(box).to_have_value("向上滑一次，发送，等等")
    assert not p.evaluate("!!window.__lastChat")
    box.fill("")
    p.wait_for_function("!!window.mic")
    p.evaluate("""()=>{const r=window.mic;window.mic=null;
        r.onspeechstart();r.onspeechend();
        r.onresult({results:[{isFinal:true,0:{transcript:'Loop，向上滑一次，发送'}}]});
        r.onspeechstart();r.onend()}""")
    expect(box).to_have_value("向上滑一次")
    assert not p.evaluate("!!window.__lastChat")
    box.fill("")
    p.wait_for_function("!!window.mic")
    p.evaluate("""()=>window.mic.onresult({results:[{isFinal:false,0:{transcript:'Loop，向上滑一次，发送'}}]})""")
    assert not p.evaluate("!!window.__lastChat")
    say("Loop，查看本周计划，发送。")
    expect(side.locator(".desk-line.assistant")).to_contain_text("演示模式")
    assert p.evaluate("window.__lastChat.text.startsWith('查看本周计划')")
    assert p.evaluate("window.__lastChat.speech.speechEndMs <= window.__lastChat.speech.recognizedMs")
    # A new manual selection applies to the next command. A change mid-sentence
    # only yields a draft, even if the final result includes the terminator.
    def preview(name):
        side.locator('[aria-label="形态与窗口"]').click()
        side.locator(".desk-more").get_by_text(name, exact=True).click()
        expect(l("[data-panel=phone]")).to_contain_text(name)

    preview("猫与书房")
    say("Loop，向上滑一次，发送。")
    p.wait_for_function("window.__lastChat.text==='向上滑一次'")
    assert p.evaluate("window.__lastChat.mentions") == [{"kind": "phone", "id": "C"}]
    p.wait_for_function("!!window.mic")
    p.evaluate("()=>window.mic.onspeechstart()")
    preview("树语")
    say("Loop，向下滑一次，发送。")
    expect(box).to_have_value("向下滑一次")
    assert p.evaluate("window.__lastChat.text==='向上滑一次'")
    box.fill("")
    say("Loop，继续，发送。")
    p.wait_for_function("window.__lastChat.text==='继续'")
    assert p.evaluate("!!window.__lastChat.threadId")
    assert p.evaluate("window.__lastChat.mentions") == [{"kind": "phone", "id": "A"}]
    say("Loop，停止聆听")
    expect(l(".desk-listening")).to_have_count(0)
    l("[data-panel=phone] .pip-close").click()
    print("PASS 单次听写、改口、跨句切换手机、句中换机留草稿、语音停止")

    job("running")
    phone = l("[data-panel=phone]")
    expect(phone).to_contain_text("猫与书房")
    job("done")
    expect(phone).to_have_count(0)
    job("running", "second")
    expect(phone).to_be_visible()
    phone.locator(".pip-pin").click()
    expect(phone.locator(".pip-pin")).to_have_attribute("aria-pressed", "false")
    start = phone.bounding_box()
    drag(phone.locator("[data-resize=e]"), start["x"] + start["width"] + 25, 465)
    size = phone.bounding_box()
    assert size["width"] > start["width"], (start, size)
    screen = phone.locator(".scr").bounding_box()
    assert abs(screen["width"]/screen["height"] - 9/18.6) < .002, screen
    footer = phone.locator(".ft").bounding_box()
    assert 11 <= size["y"] + size["height"] - footer["y"] - footer["height"] <= 14, (footer, size)
    drag(phone.locator(".pip-id"), 12, 70)
    tab = phone.locator(".surface-tab")
    expect(tab).to_be_visible()
    assert tab.bounding_box()["width"] == 18
    tab.hover()
    expect(phone.locator(".pip")).to_be_visible()
    p.mouse.move(780, 560)
    expect(tab).to_be_visible()
    drag(tab, 610, 100)
    expect(tab).to_have_count(0)
    assert not phone.get_attribute("data-side")
    phone.get_by_text("接管", exact=True).click()
    expect(phone).to_contain_text("交还给 Loop")
    drag(phone.locator(".pip-id"), 8, 70)
    job("done", "second")
    p.mouse.move(800, 200)
    p.wait_for_timeout(1150)
    expect(phone.locator(".pip")).to_be_visible()
    phone.get_by_text("交还给 Loop", exact=True).click()
    phone.locator(".pip-close").click()
    side.locator('[aria-label="回到工作台"]').click()
    expect(side).to_have_count(0)
    print("PASS 多机任务跟随、等比拉伸、贴边展开与脱离、接管保护")

    menu("任务进度")
    first = l("[data-panel=tasks] .desk-item").first
    first.hover()
    p.evaluate("""async () => {
        const {dragFiles}=await import('/src/loop/ui/fileDrag.ts')
        const el=document.createElement('div')
        el.id='material-sample'
        el.style='position:fixed;left:50px;top:89px;width:80px;height:60px;z-index:99999'
        document.body.appendChild(el)
        el.onpointerdown=dragFiles({paths:['E:/sample.png']})
    }""")
    target = first.bounding_box()
    drag(l("#material-sample"), target["x"]+70, target["y"]+40)
    expect(chat.locator(".desk-files")).to_contain_text("sample.png")
    expect(chat.locator(".desk-files .media-tile img").first).to_be_visible()
    assert p.evaluate("window.__lastChat.text==='继续'")
    job("asking", "review")
    expect(l("[data-panel=todo]")).to_contain_text("跟随测试")
    print("PASS 拖入任务草稿、新待办浮现")
    assert not errors, errors


if __name__ == "__main__":
    url = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:5173"
    assert urlparse(url).hostname in ("localhost", "127.0.0.1")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        for theme in ("light", "dark"):
            page = browser.new_page(viewport={"width": 1500, "height": 960}, color_scheme=theme)
            run(page, url, theme)
            page.close()
        browser.close()
