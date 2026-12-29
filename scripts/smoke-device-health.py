"""Exercise device health, reader view, approval boundaries and return paths on mock only."""
from playwright.sync_api import sync_playwright, expect
import sys
def verify(p,url):
    issues=[]
    p.on("pageerror",lambda error:issues.append(str(error)))
    p.set_default_timeout(6500)
    p.goto(url.rstrip("/")+"/?mock&reply-colors")
    p.locator(".rail").wait_for(timeout=15000)
    assert p.evaluate("!!window.__mockEmit")
    p.evaluate("""()=>{
      const host=window.__TAURI_INTERNALS__,invoke=host.invoke;
      window.ops=[];
      host.invoke=async(name,args)=>{
        if(name==="loop_takeover"||name==="loop_device_health")ops.push([name,args]);
        if(name==="loop_device_events"&&window.events) return window.events;
        if(name==="loop_device_health"&&window.problem)throw Error("连接测试失败");
        return invoke(name,args)
      }
    }""")
    def hit(label,scope="body"):
        p.locator(scope).get_by_text(label,exact=True).first.click()
    p.locator('.rail [title="账号"]').click()
    hit("@小鹿厨房日常",".acctlist")
    hit("查看画面")
    expect(p.locator(".pip .pip-id")).to_contain_text("小鹿")
    assert not p.evaluate("ops.some(x=>x[0]==='loop_takeover')")
    hit("侧边查看",".pip")
    expect(p.locator(".pip.embedded")).to_be_visible()
    hit("接管",".pip")
    expect(p.locator(".pip")).to_contain_text("交还给 Loop")
    hit("交还给 Loop",".pip")
    expect(p.locator(".pip")).not_to_contain_text("交还给 Loop")
    hit("独立窗口",".pip")
    p.locator(".pip-close").first.click()
    expect(p.locator(".account-device-meta")).to_contain_text("小鹿")
    p.locator(".account-device-meta button").nth(1).click()
    hit("设备健康",".pd2")
    h=p.locator(".dh-panel")
    expect(h).to_contain_text("可用存储")
    expect(h).to_contain_text("没有匹配的动态")
    hit("暂停连接",".dh-panel")
    hit("取消",".dh-panel")
    assert not p.evaluate("ops.some(x=>x[1].action==='pause')")
    hit("暂停连接",".dh-panel")
    hit("确认暂停",".dh-panel")
    expect(h).to_contain_text("已主动暂停")
    hit("恢复连接",".dh-panel")
    expect(h).to_contain_text("已连接")
    h.locator("summary").first.click()
    h.get_by_label("开启微信商务提醒").click()
    h.get_by_label("关闭微信商务提醒").click()
    expect(h.get_by_label("开启微信商务提醒")).to_be_enabled()
    p.evaluate("window.problem=true")
    hit("重新检测",".dh-panel")
    expect(h).to_contain_text("连接测试失败")
    p.evaluate("""window.problem=false;window.events={items:[{seq:1,phoneId:"B",app:"com.tencent.mm",kind:"business.lead",at:Date.now()}],next:1,missed:false}""")
    hit("重新检测",".dh-panel")
    expect(h).to_contain_text("可能有商务咨询")
    expect(h.get_by_text("连接排查",exact=True)).to_have_count(1)
    for width in [1440,960]:
        p.set_viewport_size({"width":width,"height":900})
        h.get_by_text("重新检测").hover()
        assert h.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        if len(sys.argv)>2:p.screenshot(path=sys.argv[2]+str(width)+".png")
        p.locator(".theme-trigger").first.click()
    hit("‹ 返回运行概况",".pd2")
    expect(p.locator(".device-overview")).to_be_visible()
    p.set_viewport_size({"width":1440,"height":900})
    p.evaluate("""()=>{
      window.sent=[];
      const host=window.__TAURI_INTERNALS__,orig=host.invoke;
      host.invoke=async(cmd,args)=>{
        if(cmd==="loop_chat"){sent.push(args);return {threadId:"material-test"};}
        return orig(cmd,args);
      };
      window.incoming={phoneId:"B",name:"test.mp4",direction:"down",localPath:"test.mp4",id:"incoming",size:512,done:8,status:"running",createdAt:Date.now()};
      __mockEmit("loop://transfer",incoming);
    }""")
    p.locator(".rail [title=文件]").click()
    p.get_by_role("button",name="传输记录",exact=True).first.click()
    panel=p.locator(".fx-panel")
    def action(name):
        panel.get_by_role("button",name=name,exact=True).first.click()
    action("传完后创作")
    action("确认委托")
    action("撤销传完后创作")
    p.evaluate("""()=>{ __mockEmit("loop://transfer",{...incoming,status:"done",integrity:"verified"});
      __mockEmit("loop://transfer",{...incoming,id:"second"}); }""")
    action("传完后创作")
    action("确认委托")
    assert p.evaluate("sent.length===0")
    p.evaluate("""()=>{for(let n=0;n<2;n++)__mockEmit("loop://transfer",{...incoming,id:"second",status:"done",integrity:"verified"})}""")
    expect(panel).to_contain_text("查看创意对话")
    assert p.evaluate("sent.length===1 && sent[0].files[0]==='test.mp4' && !sent[0].modes.fullAccess")
    action("重试")
    expect(panel).to_contain_text("已传到手机")
    assert not issues,issues
    print("PASS phone preview, takeover, recovery, health and notification scope")
if __name__=="__main__":
    with sync_playwright() as pw:
        b=pw.chromium.launch(channel="msedge" if sys.platform=="win32" else None)
        try:verify(b.new_page(viewport={"width":1440,"height":900}),sys.argv[1])
        finally:b.close()
