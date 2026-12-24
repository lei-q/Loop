"""Run against a local Vite server. All model, phone and send calls are fixtures."""
import sys
from playwright.sync_api import sync_playwright, expect


def run(page, url):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.route_web_socket("ws://127.0.0.1:9919/**", lambda ws: None)
    page.goto(url.rstrip("/") + "/?mock&ws=9919:test")
    def connect():
        page.wait_for_selector(".rail")
        page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("Only runs in a mock host");
      delete window.__mockEmit;
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      const screen = (id, title, text) => ({phoneId:id,package:"chat.app",title,
        lines:[{side:"other",text}],empty:true,focused:false});
      window.chats = {A:screen("A","甲客户","能发样品吗？"),B:screen("B","乙客户","明天见吗？")};
      window.writes = []; window.drafts = []; window.opens = []; window.hosts=[]; window.stops=[]; window.reads=0;
      host.invoke = async (cmd, args) => {
        if (cmd==="loop_business_read") {
          window.reads++;
          if (window.outside) return null;
          if (window.offline) throw Error("手机断开");
          return structuredClone(chats[args.phoneId]);
        }
        if (cmd==="loop_business_open") {
          opens.push(args.screen.title);
          if(window.delayOpen) await new Promise(resolve=>window.finishOpen=resolve);
          return structuredClone(chats[args.screen.phoneId]);
        }
        if(cmd==="loop_business_host"){hosts.push(args);return 'session-'+hosts.length}
        if(cmd==="loop_business_stop_hosting"){stops.push(args.session);return}
        if (cmd==="loop_business_draft") {
          drafts.push(args);
          if(window.modelFail)throw Error("模型不可用");
          const text = window.replyOverride || (window.repeat ? args.previous : "模型文案" + drafts.length);
          if(window.delayDraft) await new Promise(resolve=>window.finishDraft=resolve);
          return {text,model:"测试模型",cacheHit:false,cachedTokens:args.previous?88:0,style:args.personal?"短句，常用“要不”":null};
        }
        if (cmd==="loop_business_write") {
          writes.push(args);
          if(window.delayWrite) await new Promise(resolve=>window.finishWrite=resolve);
          if (writes.length===1) throw Error("临时写入失败");
          const s=chats[args.expected.phoneId];
          if (s.title!==args.expected.title) throw Error("收件人不一致");
          if(window.conflict && !args.replace)return "conflict:version1";
          if(args.send)window.echo=()=>s.lines.push({side:"me",text:args.text});
          return args.send?"tapped":"placed";
        }
        return invoke(cmd,args);
      };
    }""")
    connect()
    page.locator('.rail [title="商务"]').click()
    ui = page.locator(".business")
    box = ui.get_by_label("回复草稿")
    click = lambda name: ui.get_by_role("button", name=name, exact=True).click()
    send = lambda: ui.locator(".reply .btn.pri.lg").click()
    expect(ui.locator(".pcol .phone canvas")).to_be_visible()
    expect(ui.get_by_text("查看手机", exact=True)).to_have_count(0)
    expect(box).to_have_value("模型文案1")
    expect(ui.get_by_role("progressbar")).to_have_count(0)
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
    page.evaluate("window.delayOpen=true")
    ui.locator(".citem", has_text="甲客户").click()
    expect(ui.get_by_role("progressbar")).to_have_accessible_name("正在进入「甲客户」")
    expect(phone).to_be_disabled()
    panel=ui.locator(".phone-progress").bounding_box()
    mirror=ui.locator(".pcol .phone canvas").bounding_box()
    assert panel["y"] >= mirror["y"]+mirror["height"] and panel["height"]<40
    expect(ui.locator(".citem").first).to_be_disabled()
    expect(ui.locator(".mirror-content")).to_have_attribute("inert","")
    page.keyboard.press("Control+Enter")
    assert page.evaluate("opens.length===1 && !writes.length")
    page.evaluate("window.readsAtOpen=reads;window.delayOpen=false;finishOpen()")
    expect(phone).to_be_enabled()
    expect(phone).to_have_value("A")
    expect(ui.locator(".ahd h2")).to_contain_text("甲客户")
    assert page.evaluate("reads===readsAtOpen")
    page.evaluate("window.delayDraft=true")
    click("换个思路")
    page.wait_for_function("typeof window.finishDraft==='function'")
    box.fill("手动改好的草稿")
    page.evaluate("finishDraft(); window.delayDraft=false; window.offline=true")
    click("立即同步")
    expect(ui.get_by_role("status")).to_contain_text("手机断开")
    expect(box).to_have_value("手动改好的草稿")
    click("立即同步")
    expect(box).to_have_value("手动改好的草稿")
    page.evaluate("window.offline=false")
    click("立即同步")
    expect(ui.get_by_text("已自动同步")).to_be_visible()
    send()
    expect(ui.get_by_role("alert")).to_contain_text("临时写入失败")
    click("立即同步")
    expect(ui.get_by_role("alert")).to_contain_text("临时写入失败")
    page.evaluate("window.delayWrite=true")
    send()
    expect(ui.get_by_role("progressbar")).to_have_accessible_name("正在写入并发送回复")
    page.keyboard.press("Control+Enter")
    page.evaluate("window.delayWrite=false;finishWrite()")
    expect(ui.get_by_role("progressbar")).to_have_accessible_name("正在检查聊天记录")
    expect(ui.locator(".done")).to_have_count(0)
    page.keyboard.press("Control+Enter")
    assert page.evaluate("writes.length===2")
    page.evaluate("echo()")
    expect(ui.get_by_role("status")).to_contain_text("聊天记录中已看到")
    expect(ui.locator(".done")).to_contain_text("已回复")
    expect(ui.get_by_label("回复草稿")).to_have_count(0)
    expect(ui.locator(".reply .btn.pri.lg")).to_have_count(0)
    assert page.evaluate("writes.length===2 && writes.every(w=>w.expected.phoneId==='A' && w.text==='手动改好的草稿')")
    page.evaluate("chats.A.lines.push({side:'other',text:'还有蓝色吗？'})")
    click("立即同步")
    expect(box).to_have_value("模型文案5")
    ui.locator(".citem", has_text="乙客户").click()
    expect(phone).to_have_value("B")
    box.fill("已编辑")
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
    expect(ui.get_by_text("模型没有返回不同的内容。原稿已保留。")).to_be_visible()
    expect(box).to_have_value("")
    click("恢复上一稿")
    expect(box).to_have_value("安排付款")
    page.evaluate("chats.B.title='丙客户';window.repeat=false")
    click("立即同步")
    expect(ui.locator(".ahd h2")).to_contain_text("丙客户")
    ui.locator(".citem", has_text="乙客户").click()
    expect(ui.get_by_role("status")).to_contain_text("没有进入所选会话")
    expect(ui.get_by_role("button",name="核对手机当前会话")).to_be_enabled()
    expect(ui.get_by_role("button",name="发送 Ctrl")).to_have_count(0)
    assert page.evaluate("opens.filter(x=>x==='乙客户').length===2 && writes.length===3")
    page.evaluate("chats.B.title='乙客户'")
    click("重新进入会话")
    expect(ui.get_by_text("已自动同步")).to_be_visible()
    box.fill("测试超时")
    send()
    expect(ui.get_by_role("progressbar")).to_be_visible()
    expect(ui.get_by_role("alert")).to_contain_text("发送结果未知",timeout=13000)
    expect(ui.locator(".done")).to_have_count(0)
    page.keyboard.press("Control+Enter")
    assert page.evaluate("writes.length===4")
    page.evaluate("echo()")
    click("立即同步")
    expect(ui.locator(".done")).to_contain_text("已回复")
    page.evaluate("chats.B.title='空会话'; chats.B.lines=[]; chats.B.empty=false; window.conflict=true")
    click("立即同步")
    expect(ui.locator(".ahd h2")).to_contain_text("空会话")
    expect(box).to_have_value("")
    box.fill("你好，先确认一下。")
    send()
    expect(ui.get_by_role("alert")).to_contain_text("另一份草稿")
    page.keyboard.press("Control+Enter")
    assert page.evaluate("writes.length===5 && !writes[4].replace")
    click("保留手机草稿")
    expect(box).to_have_value("你好，先确认一下。")
    send()
    click("替换并发送")
    assert page.evaluate("writes.length===7 && writes[6].replace==='version1' && writes[6].text===writes[5].text")
    page.evaluate("chats.B.empty=true; echo()")
    expect(ui.locator(".done")).to_contain_text("已回复")
    page.evaluate("chats.B.title='已有会话';chats.B.lines=[{side:'me',text:'已回复'}]")
    click("立即同步")
    expect(box).to_have_value("")
    page.evaluate("""() => {
        window.preInboxDrafts=drafts.length;
        Object.assign(chats.B,{package:"com.tencent.mm", title:"微信（1 5）", lines:[{side:"other",text:"列表预览"}]});
    }""")
    click("立即同步")
    expect(ui.get_by_role("button",name="核对手机当前会话")).to_be_enabled()
    expect(ui.locator(".citem",has_text="微信（1 5）")).to_have_count(0)
    assert page.evaluate("drafts.length===preInboxDrafts")
    page.evaluate("chats.B.title='甲、'; chats.B.lines=[{side:'other',text:'你好'}]")
    click("核对手机当前会话")
    expect(ui.locator(".ahd h2")).to_contain_text("甲、")
    expect(box).to_have_value("模型文案"+str(page.evaluate("preInboxDrafts+1")))
    expect(ui.get_by_role("button",name="发送 Ctrl")).to_be_enabled()
    assert page.evaluate("writes.length===7 && drafts.at(-1).screen.lines[0].text==='你好'")
    # Continue on the same phone across cropped views and multiple replies.
    page.evaluate("window.conflict=false")
    def start():
        click("Loop 托管")
        expect(ui.get_by_text("确认开启自动发送")).to_be_visible()
        click("确认开启自动发送")
        expect(ui.get_by_text("Loop 托管中",exact=True)).to_be_visible()
    def incoming(msg, sync=True):
        page.evaluate("msg=>chats.B.lines.push({side:'other',text:msg})", msg)
        if sync:
            click("立即同步")
    start()
    assert page.evaluate("writes.length===7 && hosts[0].limit===3")
    for n in range(3):
        incoming("可以做蓝色吗"+str(n), sync=False)
        expect(ui.locator(".host-bar")).to_contain_text("秒后发送")
        page.wait_for_function("n=>writes.length===8+n",arg=n,timeout=6500)
        assert page.evaluate("writes.at(-1).session==='session-1' && drafts.at(-1).managed && writes.at(-1).send")
        page.evaluate("echo();chats.B.lines=chats.B.lines.slice(-2)")
        expect(ui.locator(".done")).to_be_visible()
    assert page.evaluate("stops.includes('session-1') && drafts.at(-1).screen.lines.length===6")
    expect(ui.get_by_text("已完成 3 轮托管",exact=False)).to_be_visible()
    click("继续补充")
    expect(box).to_have_value("")
    box.fill("再补充一句")
    send()
    page.evaluate("echo()")
    expect(ui.locator(".done")).to_be_visible()
    assert page.evaluate("writes.length===11 && !writes.at(-1).session")
    start()
    incoming("可以先付款吗？")
    expect(ui.locator(".host-reason")).to_contain_text("金额")
    assert page.evaluate("writes.length===11 && stops.includes('session-2')")
    start()
    incoming("想看看搭配")
    expect(ui.locator(".host-bar")).to_contain_text("秒后发送")
    page.evaluate("window.replacedDraft=drafts.length")
    incoming("另外还有绿色吗")
    expect(box).to_have_value("模型文案"+str(page.evaluate("replacedDraft+1")))
    expect(ui.locator(".host-bar")).to_contain_text("秒后发送")
    click("停止托管")
    expect(ui.locator(".host-bar")).not_to_contain_text("秒后发送")
    start()
    page.evaluate("window.modelFail=true")
    incoming("要大号的")
    expect(ui.locator(".host-reason")).to_contain_text("模型")
    page.evaluate("window.modelFail=false")
    start()
    page.evaluate("window.replyOverride='【交给本人】'")
    incoming("再看看黑色的")
    expect(ui.locator(".host-reason")).to_contain_text("需要你处理")
    page.evaluate("window.replyOverride='再补充一句'")
    start()
    incoming("还有什么颜色")
    expect(ui.locator(".host-reason")).to_contain_text("重复")
    page.evaluate("window.replyOverride=''")
    start()
    incoming("收到的货损坏了")
    expect(ui.locator(".host-reason")).to_contain_text("本人")
    start()
    page.evaluate("chats.B.title='另外的联系人'")
    click("立即同步")
    expect(ui.locator(".ahd h2")).to_contain_text("另外的联系人")
    assert page.evaluate("writes.length===11 && stops.length===8")
    # Each chat owns its stage, per-stage objectives and style. No canned draft in flight.
    page.evaluate("chats.B.lines=[{side:'other',text:'最近在忙什么'}];window.delayDraft=true;window.finishDraft=null")
    click("立即同步")
    page.wait_for_function("typeof window.finishDraft==='function'")
    expect(box).to_have_value("")
    expect(ui.get_by_role("button",name="发送 Ctrl")).to_be_disabled()
    page.evaluate("window.delayDraft=false;finishDraft()")
    expect(ui.locator(".lb2")).to_contain_text("测试模型")
    voice=ui.get_by_role("switch",name="用我的语气")
    expect(voice).to_have_attribute("aria-checked","false")
    voice.click()
    expect(ui.locator(".style-cues")).to_contain_text("短句")
    assert page.evaluate("drafts.at(-1).personal && drafts.at(-1).goal===''")
    def edit_goal(stage, goal):
        ui.locator(".goal-link").click()
        ui.get_by_label("对话阶段").select_option(str(stage))
        ui.get_by_label("阶段目的").fill(goal)
        click("保存并起草")
        expect(ui.locator(".goal-link")).to_contain_text(goal)
        expect(ui.locator(".lb2")).to_contain_text("测试模型")
    edit_goal(1,"先确认需求")
    assert page.evaluate("drafts.at(-1).stage==='需求' && drafts.at(-1).goal==='先确认需求' && drafts.at(-1).personal")
    edit_goal(2,"一起看展")
    assert page.evaluate("drafts.at(-1).stage==='方案' && drafts.at(-1).goal==='一起看展'")
    assert page.evaluate("!drafts.at(-1).previous && drafts.at(-1).sessionId")
    first_session=page.evaluate("drafts.at(-1).sessionId")
    page.evaluate("window.delayDraft=true;window.finishDraft=null")
    click("换个思路")
    page.wait_for_function("typeof window.finishDraft==='function'")
    page.evaluate("window.savedB=structuredClone(chats.B);chats.B.title='会话二';window.delayDraft=false")
    click("立即同步")
    expect(ui.locator(".goal-link")).to_contain_text("设置阶段目的")
    expect(voice).to_have_attribute("aria-checked","false")
    expect(ui.locator(".lb2")).to_contain_text("测试模型")
    assert page.evaluate("!drafts.at(-1).personal && !drafts.at(-1).goal")
    assert page.evaluate("drafts.at(-1).sessionId") != first_session
    page.evaluate("window.currentDraft=drafts.length;finishDraft()")
    expect(box).to_have_value("模型文案"+str(page.evaluate("currentDraft")))
    page.evaluate("chats.B=savedB;chats.B.lines.push({side:'other',text:'周六有空吗'})")
    click("立即同步")
    expect(ui.locator(".goal-link")).to_contain_text("一起看展")
    expect(voice).to_have_attribute("aria-checked","true")
    expect(ui.locator(".style-cues")).to_contain_text("短句")
    assert page.evaluate("drafts.at(-1).screen.lines.length===2 && drafts.at(-1).goal==='一起看展'")
    ui.locator(".goal-link").click()
    ui.get_by_label("对话阶段").select_option("1")
    expect(ui.get_by_label("阶段目的")).to_have_value("先确认需求")
    click("取消")
    voice.click()
    expect(ui.locator(".style-cues")).to_have_count(0)
    expect(ui.locator(".lb2")).to_contain_text("测试模型")
    assert page.evaluate("!drafts.at(-1).personal && writes.length===11")
    assert page.evaluate("drafts.at(-1).sessionId") == first_session
    # Restore per-contact settings after a full reload, then clear only the fixture's data.
    voice.click()
    expect(ui.locator(".style-cues")).to_contain_text("短句")
    state=page.evaluate("chats.B")
    page.reload()
    connect()
    page.evaluate("state=>{chats.B=state}",state)
    page.locator('.rail [title="商务"]').click()
    phone.select_option("B")
    expect(ui.locator(".goal-link")).to_contain_text("一起看展")
    expect(ui.locator(".style-cues")).to_contain_text("短句")
    assert page.evaluate("drafts.at(-1).sessionId") == first_session
    page.once("dialog",lambda dialog:dialog.accept())
    click("清除本机记录")
    expect(ui.locator(".goal-link")).to_contain_text("设置阶段目的")
    expect(voice).to_have_attribute("aria-checked","false")
    expect(ui.locator(".lb2")).to_contain_text("测试模型")
    assert page.evaluate("drafts.at(-1).sessionId") != first_session
    assert page.evaluate("!localStorage.getItem('loop.business.directions.v1') && writes.length===0")
    assert not errors, errors
    print("Business smoke passed")


if __name__ == "__main__":
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge")
        run(browser.new_page(viewport={"width": 1440, "height": 900}),
            sys.argv[1] if len(sys.argv)>1 else "http://localhost:5173")
        browser.close()
