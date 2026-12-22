"""Run against a local Vite server. All model, phone and send calls are fixtures."""
import sys
from playwright.sync_api import sync_playwright, expect


def run(page, url):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.route_web_socket("ws://127.0.0.1:9919/**", lambda ws: None)
    page.goto(url.rstrip("/") + "/?mock&ws=9919:test")
    page.wait_for_selector(".rail")
    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("Only runs in a mock host");
      delete window.__mockEmit;
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      const screen = (id, title, text) => ({phoneId:id,package:"chat.app",title,
        lines:[{side:"other",text}],empty:true,focused:false});
      window.chats = {A:screen("A","甲客户","能发样品吗？"),B:screen("B","乙客户","明天见吗？")};
      window.writes = []; window.drafts = [];
      host.invoke = async (cmd, args) => {
        if (cmd==="loop_business_read") {
          if (window.outside) return null;
          if (window.offline) throw Error("手机断开");
          return structuredClone(chats[args.phoneId]);
        }
        if (cmd==="loop_business_draft") {
          drafts.push(args);
          const text = window.repeat ? args.previous : "模型文案" + drafts.length;
          if(window.delayDraft) await new Promise(resolve=>window.finishDraft=resolve);
          return text;
        }
        if (cmd==="loop_business_write") {
          writes.push(args);
          if (writes.length===1) throw Error("临时写入失败");
          const s=chats[args.expected.phoneId];
          if (s.title!==args.expected.title) throw Error("收件人不一致");
          if(args.send)window.echo=()=>s.lines.push({side:"me",text:args.text});
          return args.send?"tapped":"placed";
        }
        return invoke(cmd,args);
      };
    }""")
    page.locator('.rail [title="商务"]').click()
    ui = page.locator(".business")
    box = ui.get_by_label("回复草稿")
    click = lambda name: ui.get_by_role("button", name=name, exact=True).click()
    send = lambda: ui.locator(".reply .btn.pri.lg").click()
    expect(ui.locator(".pcol .phone canvas")).to_be_visible()
    expect(ui.get_by_text("查看手机", exact=True)).to_have_count(0)
    expect(box).to_have_value("模型文案1")
    expect(box).to_have_attribute("rows", "3")
    expect(ui.locator(".citem .default-avatar")).to_be_visible()
    assert "default-avatars-" in ui.locator(".citem .default-avatar").evaluate("e=>getComputedStyle(e).backgroundImage")
    click("换个思路")
    expect(box).to_have_value("模型文案2")
    assert page.evaluate("drafts[1].previous==='模型文案1' && drafts[1].screen.lines[0].text==='能发样品吗？'")
    click("恢复上一稿")
    expect(box).to_have_value("模型文案1")
    phone = ui.get_by_label("选择手机")
    phone.select_option("B")
    expect(ui.locator(".ahd h2")).to_contain_text("乙客户")
    ui.locator(".citem", has_text="甲客户").click()
    expect(phone).to_have_value("A")
    expect(ui.locator(".ahd h2")).to_contain_text("甲客户")
    page.evaluate("window.delayDraft=true")
    click("换个思路")
    page.wait_for_function("typeof window.finishDraft==='function'")
    box.fill("手动改好的草稿")
    page.evaluate("finishDraft(); window.delayDraft=false; window.offline=true")
    click("立即同步")
    expect(ui.get_by_role("status")).to_contain_text("手机断开")
    expect(box).to_have_value("手动改好的草稿")
    page.evaluate("window.outside=true")
    click("立即同步")
    expect(ui.get_by_text("等待打开聊天")).to_be_visible()
    expect(box).to_have_count(0)
    page.evaluate("window.outside=false")
    click("立即同步")
    expect(box).to_have_value("手动改好的草稿")
    page.evaluate("window.offline=false")
    send()
    click("确认发出")
    expect(ui.get_by_role("status")).to_contain_text("临时写入失败")
    send()
    click("确认发出")
    expect(ui.get_by_text("已核对，继续编辑")).to_be_visible()
    page.keyboard.press("Control+Enter")
    page.keyboard.press("Control+Enter")
    assert page.evaluate("writes.length===2")
    page.evaluate("echo()")
    click("立即同步")
    expect(ui.get_by_role("status")).to_contain_text("投屏中已看到")
    expect(box).to_have_value("")
    expect(ui.locator(".reply .btn.pri.lg")).to_be_disabled()
    assert page.evaluate("writes.length===2 && writes.every(w=>w.expected.phoneId==='A' && w.text==='手动改好的草稿')")
    ui.locator(".citem", has_text="乙客户").click()
    expect(phone).to_have_value("B")
    box.fill("已编辑")
    send()
    page.evaluate("chats.B.lines.push({side:'other',text:'改到后天如何？'})")
    click("立即同步")
    expect(ui.get_by_text("确认发出")).to_have_count(0)
    expect(box).to_have_value("已编辑")
    box.fill("安排付款")
    send()
    click("放进手机输入框")
    expect(ui.get_by_role("status")).to_contain_text("已放进手机输入框")
    assert page.evaluate("writes.length===3 && !writes[2].send && writes[2].expected.phoneId==='B'")
    page.evaluate("window.repeat=true")
    click("换个思路")
    expect(box).not_to_have_value("安排付款")
    expect(ui.get_by_text("模型未返回新内容，当前为本地草稿。")).to_be_visible()
    click("恢复上一稿")
    expect(box).to_have_value("安排付款")
    page.evaluate("chats.B.title='丙客户';window.repeat=false")
    click("立即同步")
    expect(ui.locator(".ahd h2")).to_contain_text("丙客户")
    ui.locator(".citem", has_text="乙客户").click()
    expect(ui.get_by_text('当前为「丙客户」',exact=False)).to_be_visible()
    send()
    expect(ui.get_by_role("status")).to_contain_text("乙客户")
    assert page.evaluate("writes.length===3")
    assert not errors, errors
    print("Business smoke passed")


if __name__ == "__main__":
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge")
        run(browser.new_page(viewport={"width": 1440, "height": 900}),
            sys.argv[1] if len(sys.argv)>1 else "http://localhost:5173")
        browser.close()
