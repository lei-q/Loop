"""Local ?mock only. Intercept every write to the publishing host."""
import sys
from playwright.sync_api import sync_playwright, expect

def open_space(ctx, base):
    page = ctx.new_page()
    page.set_default_timeout(7000)
    page.goto(base.rstrip("/") + "/?mock")
    page.locator(".rail").wait_for()
    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("Only runs with mock host");
      const host=window.__TAURI_INTERNALS__, invoke=host.invoke;
      window.requests=[]; window.checked=[]; window.writes=[];
      host.invoke=async(cmd,args)=>{
        if(cmd==="loop_publish_post" || cmd==="loop_schedule_posts") {
          writes.push(cmd);
          throw Error("Unexpected publication");
        }
        if(cmd==="loop_broadcast_rewrite"){
          requests.push(args.input);
          if(args.input.platform==="douyin" && requests.length===2) throw Error("模拟平台改写失败");
        }
        if(cmd==="loop_check_post") {
          checked.push(args.post);
          if(window.checkError && args.post.accountIds[0]==="a2")throw Error("模拟预检失败");
        }
        return invoke(cmd,args);
      }
    }""")
    page.locator('.rail [title="全平台分发"]').click()
    ui = page.locator(".bc-space")
    ui.wait_for()
    return page, ui

def drafts(browser,base):
    with browser.new_context() as ctx:
        first,ui=open_space(ctx,base)
        body=ui.get_by_label("原稿正文")
        body.press_sequentially("周六下午三点，海边见。",delay=60)
        ui.get_by_role("button",name="草稿箱").click()
        expect(ui.locator(".bc-draft-row")).to_have_count(1)
        ui.locator(".bc-draft-row").click()
        other,copy=open_space(ctx,base)
        expect(copy.get_by_label("原稿正文")).to_have_value("周六下午三点，海边见。")
        body.fill("窗口甲")
        saved="Object.values(JSON.parse(localStorage.getItem('loop.broadcast.v3.groups'))).map(g=>g.source.body)"
        first.wait_for_function("()=>"+saved+".includes('窗口甲')")
        copy.get_by_label("原稿正文").fill("窗口乙")
        other.wait_for_function("()=>"+saved+".includes('窗口乙')")
        assert sorted(other.evaluate(saved))==sorted(["窗口甲","窗口乙"])
        copy.get_by_role("button",name="草稿箱").click()
        expect(copy.locator(".bc-draft-row")).to_have_count(2)
    print("Single-window edits and real concurrent drafts passed")

def workbench(browser,base):
    with browser.new_context(viewport={"width":1440,"height":900}) as ctx:
        page,ui=open_space(ctx,base)
        errors=[]
        page.on("pageerror",lambda err: errors.append(str(err)))
        def click(name):
            ui.get_by_role("button",name=name).first.click()
        def close():
            page.keyboard.press("Escape")
            expect(ui.locator("dialog[open]")).to_have_count(0)
        title=ui.get_by_label("原稿标题")
        title.fill("标题"*13)
        ui.get_by_label("原稿正文").fill("海边见")
        ui.get_by_label("原稿话题").fill("周末,摄影")
        expect(ui.locator(".bc-issue").first).to_contain_text("26 字")
        title.fill("周六三点")
        click("添加图片或视频")
        click("AI 适配各平台")
        click("全选可用账号")
        click("应用并查看 AI 适配")
        assert not page.evaluate("requests")
        click("生成建议")
        expect(ui.locator(".bc-versions")).to_contain_text("模拟平台改写失败")
        assert len(page.evaluate("requests"))==2
        assert all(set(x)=={"title","body","tags","platform"} for x in page.evaluate("requests"))
        click("采用此版本")
        click("撤销采用")
        ui.locator(".bc-variant").last.get_by_role("button",name="重新生成").click()
        expect(ui.locator(".bc-versions .bc-diff")).to_have_count(3)
        click("采用此版本")
        close()
        expect(ui.locator(".bc-tabs")).to_contain_text("已微调1")
        click("核对发布")
        expect(ui.locator(".bc-check-row")).to_have_count(3)
        posts=page.evaluate("checked")
        assert sum("演示改写" in p["body"] for p in posts)==1
        assert all("#周末 #摄影" in p["body"] and len(p["files"])==2 for p in posts)
        assert any(not p["title"] and "周六三点" in p["body"] for p in posts)
        click("返回修改")
        expect(ui.locator(".bc-tabs")).to_contain_text("待检查3")
        title.fill("周六四点")
        click("核对版本")
        expect(ui.locator(".bc-diff")).to_contain_text("周六三点")
        expect(ui.locator(".bc-diff")).to_contain_text("周六四点")
        close()
        expect(ui.locator(".bc-notice")).to_be_visible()
        page.reload()
        page.locator('.rail [title="全平台分发"]').click()
        click("核对版本")
        click("同步原稿")
        expect(ui.locator(".bc-notice")).to_have_count(0)
        click("撤销")
        expect(ui.locator(".bc-notice")).to_be_visible()
        click("核对版本")
        click("同步原稿")
        page.evaluate("""() => {
          const host=window.__TAURI_INTERNALS__, invoke=host.invoke;
          window.writes=[]; window.checkError=true;
          host.invoke=async(cmd,args)=>{
            if(cmd==="loop_publish_post"||cmd==="loop_schedule_posts"){writes.push(cmd);throw Error('unexpected')}
            if(cmd==="loop_check_post" && window.checkError && args.post.accountIds[0]==="a2")throw Error("模拟预检失败");
            return invoke(cmd,args);
          }
        }""")
        click("核对发布")
        expect(ui.locator(".bc-check-row .error")).to_contain_text("模拟预检失败")
        expect(ui.locator(".bc-confirm .primary")).to_be_disabled()
        expect(ui.locator(".bc-review input")).to_have_count(2)
        page.evaluate("checkError=false")
        click("重新检查")
        expect(ui.locator(".bc-review input")).to_have_count(3)
        expect(ui.locator(".bc-copy:not([open])")).to_have_count(3)
        repeated=ui.locator(".bc-copy").filter(has_text="成稿相同")
        expect(repeated).to_have_count(1)
        repeated.locator("summary").click()
        expect(repeated.locator(".bc-final")).to_contain_text("周六四点")
        repeated.locator("summary").click()
        for el in ui.locator(".bc-review input").all():
            el.check()
        expect(ui.locator(".bc-confirm .primary")).to_be_enabled()
        click("返回修改")
        click("核对发布")
        expect(ui.locator(".bc-review input:checked")).to_have_count(0)
        expect(ui.locator(".bc-confirm .primary")).to_be_disabled()
        click("返回修改")
        click("发布记录")
        batch=ui.locator(".bc-batch").filter(has_text="一份酱汁")
        expect(batch).to_contain_text("已核实公开 2")
        batch.get_by_role("button",name="展开").click()
        batch.get_by_role("button",name="查看运营数据").click()
        expect(page.get_by_label("选择分发原稿")).to_have_value("sauce")
        page.get_by_text("返回 · 分发",exact=True).click()
        expect(batch.locator(".bc-log-row").first).to_be_visible()
        click("返回分发")
        expect(title).to_have_value("周六四点")
        assert not page.evaluate("writes")
        assert not errors,errors
    print("AI retry, adopt/undo, version gating, scoped checks and content analytics passed")

if __name__=="__main__":
    with sync_playwright() as pw:
        browser=pw.chromium.launch(channel="msedge")
        drafts(browser,sys.argv[1])
        workbench(browser,sys.argv[1])
        browser.close()
