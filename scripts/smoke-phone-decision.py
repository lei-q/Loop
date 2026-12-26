"""Exercise the real desktop and mobile clients against the local Vite mock only."""
import sys
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright


def check(page, base, mobile, security):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_default_timeout(8000)
    page.goto(base.rstrip("/") + ("/mobile.html" if mobile else "/") + "?mock")
    page.locator(".m-tabs" if mobile else ".rail").first.wait_for()
    assert page.evaluate("!!window.__mockEmit")
    page.evaluate("""security => {
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      let open = true;
      window.answers = [];
      const task = {threadId:"t3",errandId:"err1",phoneBlocked:true,assistance:"clarify",
        options:["继续这一步","不需要，跳过","结束本次"]};
      const id = security ? "d2" : "d1";
      if (security) Object.assign(task, {assistance:"security", options:["已处理，继续","不需要，结束本次"]});
      const title = security ? "需要处理登录验证" : "是否继续核对剩余评论？";
      host.invoke = async (cmd, args) => {
        if (cmd === "loop_decide") {
          window.answers.push(args);
          open = args.text === "为什么？";
          window.__mockEmit("loop://changed", null);
          return {threadId:task.threadId,messageId:"receipt",text:"已记录",pendingDecision:open};
        }
        if (cmd === "loop_chat" || cmd === "loop_takeover") throw Error("wrong route " + cmd);
        const r = await invoke(cmd,args);
        if (cmd === "loop_errands") return r.map(e => e.id !== "err1" ? e : {...e,
          status:open?(security?"need_you":"asking"):"stopped", question:open?{kind:security?"need_you":"ask",askId:id,text:title,options:task.options}:null});
        if (cmd === "loop_today") return {...r, drafts:[], asks:open?[{id,kind:security?"verify":"decide",
          phoneId:"A",title,body:"还有两条未核实",payload:task,createdAt:Date.now()}]:[]};
        return r;
      };
      window.__mockEmit("loop://changed",null);
    }""", security)
    card = page.locator(".m-card" if mobile else ".inbox-item").filter(has_text="还有两条未核实")
    if security:
        for label in ["已处理，继续", "不需要，结束本次", "讨论", "人工操作手机"]:
            expect(card.get_by_text(label, exact=True)).to_be_visible()
        expect(card.get_by_text("不需要，跳过", exact=True)).to_have_count(0)
        card.get_by_text("不需要，结束本次", exact=True).click()
        expect(card).to_have_count(0)
        assert page.evaluate("window.answers") == [dict(askId="d2",threadId="t3",text="不需要，结束本次")]
        assert not errors, errors
        print("PASS security", "mobile" if mobile else "desktop")
        return
    for label in ["不需要，跳过", "继续这一步", "结束本次", "讨论"]:
        expect(card.get_by_text(label, exact=True)).to_be_visible()
    expect(card.get_by_text("人工操作手机", exact=True)).to_have_count(0)
    assert card.evaluate("e => e.scrollWidth <= e.clientWidth + 1")
    card.get_by_text("讨论", exact=True).click()
    box = page.locator(".m-composer textarea" if mobile else "[data-loop-composer]").last
    for i, text in enumerate(["为什么？", "不需要"], 1):
        box.fill(text)
        if mobile:
            page.locator(".m-composer button").last.click()
        else:
            box.press("Enter")
        page.wait_for_function("n => window.answers.length === n", arg=i)
        page.wait_for_function("() => !sessionStorage.getItem('loop.context') || JSON.parse(sessionStorage.getItem('loop.context'))?.askId === 'd1'" if i==1 else "() => !JSON.parse(sessionStorage.getItem('loop.context'))")
    assert page.evaluate("window.answers") == [
        dict(askId="d1",threadId="t3",text=text) for text in ["为什么？","不需要"]]
    if mobile:
        page.locator(".m-tabs").get_by_text("今天", exact=True).click()
    expect(card).to_have_count(0)
    assert not errors, errors
    print("PASS", "mobile" if mobile else "desktop")


def check_pause(page, base, mobile):
    page.set_default_timeout(7000)
    page.goto(base.rstrip("/") + ("/mobile.html" if mobile else "/") + "?mock")
    page.locator(".m-tabs" if mobile else ".rail").first.wait_for()
    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("mock only");
      const host=window.__TAURI_INTERNALS__, invoke=host.invoke;
      window.recorded=[];
      window.reminder=true;
      host.invoke=async(cmd,args)=>{
        if (cmd==="loop_close_ask" || cmd==="loop_resume_account") {
          recorded.push([cmd,args]); window.reminder=false; return;
        }
        const r=await invoke(cmd,args);
        if(cmd!=="loop_today")return r;
        const a=r.accounts[0]; a.status="paused";
        return {...r,drafts:[],asks:window.reminder?[{id:"pause",kind:"decide",
          accountId:a.id,phoneId:a.phoneId,handle:a.handle,title:"这个号连续失败，已暂停",
          body:"skill: 技能未完成：授权参数未提供 topics，无法判断哪些推荐相关；本轮仅见AI、剪辑等泛科技内容，未浏览或互动。",
          payload:{failurePause:true},createdAt:Date.now()}]:[]};
      };
      window.__mockEmit("loop://changed",null);
    }""")
    card=page.locator(".m-card" if mobile else ".inbox-item").filter(has_text="未提供 topics")
    expect(card).to_be_visible()
    expect(card.get_by_text("已处理并继续",exact=True)).to_have_count(0)
    if not mobile:
        card.get_by_text("稍后",exact=True).click()
        page.get_by_text("继续处理",exact=True).first.click()
        page.once("dialog",lambda d:d.dismiss())
        card.get_by_text("恢复账号",exact=True).click()
        assert page.evaluate("recorded") == []
    card.get_by_text("跳过",exact=True).click()
    expect(card).to_have_count(0)
    assert page.evaluate("recorded") == [["loop_close_ask",dict(id="pause",done=False)]]
    if not mobile:
        page.evaluate("window.reminder=true;window.__mockEmit('loop://changed',null)")
        page.once("dialog",lambda d:d.accept())
        card.get_by_text("恢复账号",exact=True).click()
        expect(card).to_have_count(0)
        assert page.evaluate("recorded[1]") == ["loop_resume_account",dict(accountId="a2")]
    print("PASS pause reminder", "mobile" if mobile else "desktop")


if __name__ == "__main__":
    base = sys.argv[1]
    assert urlparse(base).hostname in ("localhost", "127.0.0.1")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        for mobile in (False, True):
            page=browser.new_page(viewport=dict(width=390 if mobile else 940,height=844))
            check_pause(page,base,mobile)
            page.close()
            for security in (False, True):
                page = browser.new_page(viewport=dict(width=390 if mobile else 1350, height=844))
                check(page, base, mobile, security)
                page.close()
        browser.close()
