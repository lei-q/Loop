"""Exercise desktop journeys only against the local Vite mock."""
import sys
from playwright.sync_api import expect, sync_playwright


def run(p, base):
    errors = []
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.set_default_timeout(6000)
    p.goto(base.rstrip("/") + "/?mock&sma=ready")
    loc = p.locator
    hit = lambda label: p.get_by_text(label, exact=True).first.click()
    rail = lambda label: loc('.rail [title="' + label + '"]').click()
    expect(loc(".roster-row")).to_have_count(4)
    expect(loc("body")).not_to_contain_text("示范给它看")
    p.evaluate("""() => {
      if (!window.__mockEmit) throw Error("mock host required");
      const h=window.__TAURI_INTERNALS__, original=h.invoke;
      window.events=[]; window.sample=false; window.linked=false;
      window.refresh=()=>window.__mockEmit("loop://changed",null);
      h.invoke=async(cmd,args)=>{
        if(["loop_chat","loop_takeover","loop_run_skill_now"].includes(cmd)) events.push([cmd,args]);
        if(cmd==="loop_browser" && args.action.op==="associate"){
          if(args.action.account!=="shuyu")throw Error("错误的账号");
          if(!window.retry){window.retry=true;throw Error("请核对当前登录身份")}
          window.linked=true;return;
        }
        const r=await original(cmd,args);
        if(cmd==="loop_account")return {...r,runs:r.runs.filter(x=>x.status!=="queued")};
        if(cmd==="loop_today")return {...r,accounts:r.accounts.map(a=>({...a,
          status:"new",statusNote:"",followers:null,weekDelta:null,delta:null,followersAt:null,trend:[]}))};
        if(cmd==="loop_browser"&&args.action.op==="list"){
          const b={...r.bindings[0],profile:1,id:"ind",identity:"web-user",handle:"另一位作者",accountId:"ind",standalone:true,
            samples:sample?[{at:Date.now(),scope:"主页",metrics:{"粉丝":"0"}},{at:Date.now()-2*86400000,scope:"主页",metrics:{"粉丝":"1"}}]:[]};
          if(linked) Object.assign(b,{standalone:false,accountId:"shuyu",handle:"@树语"});
          return {...r,bindings:[...r.bindings,b]};
        }
        return r;
      };
      refresh();
    }""")
    expect(loc(".roster-row")).to_have_count(5)
    expect(loc(".roster-value")).to_have_count(0)
    expect(loc("#performance")).not_to_contain_text("近 7 天")
    expect(loc("#performance")).to_contain_text("点开账号")
    p.evaluate("sample=true;refresh()")
    web = loc(".roster-row").filter(has_text="另一位作者")
    expect(web.locator("strong")).to_contain_text("0")
    expect(web.locator(".follower-trend")).to_have_attribute("data-direction","down")
    web.click()
    expect(loc(".browser-account")).to_contain_text("web-user")
    hit("管理浏览器")
    hit("关联手机账号")
    loc(".web-settings label").filter(has_text="手机账号").locator("select").select_option("shuyu")
    hit("身份一致，确认关联")
    expect(loc(".web-settings")).to_contain_text("请核对当前登录身份")
    hit("身份一致，确认关联")
    expect(loc('.acctpage [data-active-id="shuyu"]')).to_be_visible()
    expect(loc(".account-summary .op-stats")).to_have_count(0)
    expect(loc(".acctpage")).not_to_contain_text("养号期")
    expect(loc(".account-collection")).to_contain_text("手机")
    loc(".acctlist").get_by_text("@小鹿的厨房",exact=True).click()
    hit("用手机读取一次")
    expect(loc(".account-collection")).to_contain_text("查看读取进度")
    assert p.evaluate("events.filter(x=>x[0]==='loop_run_skill_now').length") == 1
    p.evaluate("events=[]")
    rail("今天")
    expect(loc(".roster-row")).to_have_count(4)
    expect(loc(".roster-row").filter(has_text="@树语")).to_contain_text("浏览器")
    hit("任务与记录")
    hit("全部任务")
    group = loc(".task-group").filter(has_text="进行中与排队")
    expect(group.locator(".task-row").first).to_be_visible()
    group.locator(".task-group-title").click()
    expect(group.locator(".task-row")).to_have_count(0)
    group.locator(".task-group-title").click()
    for width in (940, 1440):
        p.set_viewport_size(dict(width=width,height=860))
        loc(".theme-trigger").click()
        assert loc(".task-row,.roster-row").evaluate_all("xs=>xs.every(x=>x.scrollWidth<=x.clientWidth+1)")
    rail("对话")
    p.evaluate("""async()=>{
      await window.__TAURI_INTERNALS__.invoke("loop_takeover",{phoneId:"C",take:true});
      refresh()
    }""")
    loc(".taken-bar").get_by_text("交还给 Loop",exact=True).click()
    expect(loc(".taken-bar")).to_have_count(0)
    assert [x[0] for x in p.evaluate("events")] == ["loop_takeover","loop_takeover"]
    expect(loc(".th")).to_have_count(3)
    hit("新建项目")
    loc(".form input").last.fill("第二个项目")
    hit("创建项目")
    expect(loc(".project-name")).to_have_count(3)
    hit("回评论节奏")
    loc(".project-row").filter(has_text="第二个项目").click()
    expect(loc(".cc-h h2")).to_have_text("回评论节奏")
    expect(loc(".th")).to_have_count(3)
    hit("调整顺序")
    p.get_by_label("上移账号增长").click()
    expect(loc(".project-name").first).to_have_text("账号增长")
    hit("完成排序")
    loc(".project-inline").select_option(label="第二个项目")
    expect(loc(".topic-folder").filter(has_text="第二个项目")).to_contain_text("回评论节奏")
    expect(loc(".th")).to_have_count(3)
    delete = p.get_by_title("删除项目「第二个项目」")
    p.set_viewport_size(dict(width=940,height=860))
    loc(".theme-trigger").click()
    assert loc(".folder-head").evaluate_all("xs=>xs.every(x=>x.scrollWidth<=x.clientWidth+1)")
    delete.click()
    expect(loc(".sheet2")).to_contain_text("所有话题和消息都会保留")
    p.keyboard.press("Escape")
    expect(delete).to_be_visible()
    p.evaluate("""() => {
      const h=window.__TAURI_INTERNALS__, old=h.invoke;
      h.invoke=async(cmd,args)=>{
        if(cmd==="loop_project_delete"){ h.invoke=old; throw Error("删除失败，请重试"); }
        return old(cmd,args);
      };
    }""")
    delete.click()
    hit("确认删除项目")
    expect(loc(".sheet2 [role=alert]")).to_contain_text("删除失败")
    hit("确认删除项目")
    expect(delete).to_have_count(0)
    expect(loc(".project-inline")).to_have_value("")
    expect(loc(".topic-folder").filter(has_text="未归入项目")).to_contain_text("回评论节奏")
    expect(loc(".cc-h h2")).to_have_text("回评论节奏")
    expect(loc(".th")).to_have_count(3)
    p.set_viewport_size(dict(width=1440,height=860))
    loc(".theme-trigger").click()
    p.get_by_label("打开话题工作区").click()
    hit("记忆与账号动态")
    loc(".memory-secondary summary").click()
    assert loc(".memory-secondary").inner_text().count("Loop 记得你的") == 1
    hit("查看全部记忆")
    expect(loc(".sheet2")).to_be_visible()
    p.keyboard.press("Escape")
    hit("话题工作区")
    p.get_by_label("收起话题工作区").click()
    p.get_by_label("搜索话题").fill("下周发布")
    expect(loc(".th")).to_have_count(1)
    p.get_by_label("搜索话题").fill("")
    hit("合并话题")
    loc(".form select").last.select_option("t2")
    hit("确认合并")
    expect(loc(".form")).to_contain_text("未完成的任务")
    loc(".sheet2").get_by_text("取消",exact=True).click()
    expect(loc(".th")).to_have_count(3)
    p.evaluate("""async()=>{
      const api=window.__TAURI_INTERNALS__;
      await api.invoke("loop_computer_task_stop",{id:"computer-demo"});
      localStorage.setItem("loop.documents.t1",JSON.stringify({saved:["doc.md"]}));
      window.before=await Promise.all(["t1","t2"].map(threadId=>api.invoke("loop_messages",{threadId})));
    }""")
    hit("合并话题")
    loc(".form select").last.select_option("t2")
    hit("确认合并")
    expect(loc(".th")).to_have_count(2)
    expect(loc(".cc-h h2")).to_have_text("下周发布计划")
    assert p.evaluate("""async()=>{
      const msgs=await window.__TAURI_INTERNALS__.invoke("loop_messages",{threadId:"t2"});
      return before.flat().every(m=>msgs.some(x=>x.id===m.id))&&JSON.parse(localStorage.getItem("loop.documents.t2")).saved[0]==="doc.md";
    }""")
    assert not errors, errors
    print("PASS account sources, empty metrics, retry, task groups, idle release, folders, merge")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        try:
            run(browser.new_page(viewport=dict(width=1360,height=860)),sys.argv[1])
        finally:
            browser.close()
