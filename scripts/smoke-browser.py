"""Local mock only. No social sites, messages or real uploads."""
import sys
from playwright.sync_api import sync_playwright, expect

def run(page, base):
    page.set_default_timeout(12000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(base.rstrip("/") + "/?mock",timeout=45000)
    page.locator(".rail").wait_for()
    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error('mock host required');
      const host=window.__TAURI_INTERNALS__, old=host.invoke;
      window.checked=[];
      window.actions=[];
      let job=null,result=null,minutes=0,alert="";
      window.linked=false;
      const msg="小红书 · 登录已失效";
      host.invoke=async(cmd,args)=>{
        if(cmd==='loop_publish_post'||cmd==='loop_schedule_posts')throw Error('submission disabled');
        if(cmd==='loop_check_post')window.checked.push(args.post);
        if(cmd==='loop_browser'){
          const a=args.action;
          if(a.op==='alerts')return alert?[alert]:[];
          if(a.op==='list'){
            const data=await old(cmd,args);
            return {...data,installed:true,jobs:job?[job]:[],results:result?[result]:[],
              bindings:window.linked?data.bindings.map(b=>({...b,intervalMin:minutes,alert,detail:alert||b.detail})):[]};
          }
          window.actions.push(a.op);
          if(a.op==='probe')return {identity:"演示账号"};
          if(a.op==='bind'){window.binding=a;window.linked=true;}
          if(a.op==='schedule')minutes=a.minutes;
          if(a.op==='check')alert=msg;
          if(a.op==='acknowledge')alert="";
          if(a.op==='resolve'){
            result={...job,title:"模拟作品",submittedAt:Date.now()};
            job=null;
          }
          if(a.op==='recover')result={...result,candidate:"https://www.xiaohongshu.com/explore/abc"};
          if(a.op==='confirmLink')result={...result,link:a.url};
          if(a.op==='fill')job.attempted=true;
          return null;
        }
        return old(cmd,args);
      };
      window.enqueue=()=>{ job={task:'fixture',handle:'@小鹿的厨房',platform:'xhs',attempted:false,post:window.checked.find(x=>x.browserBinding)} };
    }""")
    page.locator('.rail [title="账号"]').click()
    def switch(tab):
        page.locator(".manager-head").get_by_role("button", name=tab, exact=True).click()
    page.locator(".acctlist").get_by_text("@树语",exact=True).click()
    page.locator(".browser-account").get_by_text("关联浏览器",exact=True).click()
    expect(page.get_by_label("小红书手机账号")).to_have_value("shuyu")
    row=page.locator("article.web-focused")
    expect(row).to_have_attribute("aria-label","小红书浏览器")
    row.get_by_label("小红书手机账号").select_option("a2")
    row.get_by_text("登录并关联",exact=True).click()
    expect(row.get_by_text("身份一致，关联",exact=True)).to_be_disabled()
    row.get_by_text("检测页面",exact=True).click()
    row.get_by_text("身份一致，关联",exact=True).click()
    expect(row.get_by_text("打开后台",exact=True)).to_be_visible()
    assert page.evaluate("window.binding")==dict(op="bind",platform="xhs",identity="演示账号",account="a2")
    switch("账号")
    page.locator(".acctlist").get_by_text("@树语",exact=True).click()
    expect(page.locator(".browser-account")).to_contain_text("此平台已关联 @小鹿的厨房")
    page.locator(".acctlist").get_by_text("@小鹿的厨房",exact=True).click()
    expect(page.locator(".browser-account")).to_contain_text("演示账号 · 已核验")
    switch("App")
    page.locator('.binding-filters button[title="小红书"]').click()
    expect(page.locator(".browser-account")).to_contain_text("@小鹿的厨房 · 演示账号")
    expect(page.locator(".binding-accounts")).to_contain_text("浏览器")
    page.locator(".browser-account").get_by_text("管理浏览器",exact=True).click()
    expect(page.locator(".web-focused")).to_contain_text("演示账号")
    expect(page.locator('article[aria-label="哔哩哔哩浏览器"], article[aria-label="B站浏览器"]').get_by_text("添加手机账号")).to_be_visible()
    switch("手机")
    page.get_by_role("button", name="浏览器", exact=True).click()
    env=page.locator(".web-env")
    expect(env.get_by_text("国内环境",exact=True)).to_be_visible()
    expect(env.get_by_text("海外环境",exact=True)).to_be_visible()
    expect(env.get_by_role("button",name="测试连接")).to_be_disabled()
    env.get_by_text("登录检查和数据采集",exact=False).click()
    env.get_by_label("小红书检查频率").select_option("60")
    env.get_by_role("button",name="立即采集").click()
    env.get_by_role("button",name="立即检查").click()
    page.get_by_role("button",name="浏览器提醒",exact=False).click()
    env.get_by_role("button",name="知道了").click()
    expect(page.get_by_role("button",name="浏览器提醒",exact=False)).to_have_count(0)
    env.get_by_role("button",name="打开后台").click()
    expect(env.get_by_role("button",name="检测页面")).to_be_visible()
    page.locator('.rail [title="全平台分发"]').click()
    ui=page.locator(".bc-space")
    def click(name):
        ui.get_by_role("button",name=name).first.click()
    ui.get_by_label("原稿正文").fill("浏览器测试")
    click("发布范围")
    click("全选可用账号")
    click("应用发布范围")
    route=ui.get_by_label("@小鹿的厨房发布方式")
    expect(route).to_have_value("")
    route.select_option(label="国内浏览器")
    click("检查并发布")
    expect(ui.locator(".bc-check-row")).to_have_count(3)
    posts=page.evaluate("checked")
    assert [(p["accountIds"][0],p.get("browserBinding")) for p in posts if p.get("browserBinding")]==[("a2","demo-web")], posts
    click("返回修改")
    page.evaluate("enqueue()")
    page.locator('.rail [title="账号"]').click()
    page.locator('.rail [title="全平台分发"]').click()
    click("发布记录")
    click("打开发布页")
    click("辅助填写")
    click("身份一致，辅助填写")
    expect(ui.get_by_text("已尝试辅助填写",exact=False)).to_be_visible()
    expect(ui.get_by_role("button",name="辅助填写")).to_have_count(0)
    click("我已在网页提交")
    click("确认已提交")
    expect(ui.get_by_role("button",name="我已在网页提交")).to_have_count(0)
    click("查找链接")
    expect(ui.get_by_label("作品链接",exact=True)).to_have_value("https://www.xiaohongshu.com/explore/abc")
    click("确认链接")
    expect(ui.get_by_text("已记录作品链接",exact=False)).to_be_visible()
    assert page.evaluate("actions")==["open","probe","bind","schedule","collect","check","acknowledge","open","prepare","fill","resolve","recover","confirmLink"]
    page.locator('.rail [title="账号"]').click()
    switch("手机")
    page.get_by_role("button",name="浏览器",exact=True).click()
    page.locator('article[aria-label="微信视频号浏览器"]').get_by_text("添加手机账号",exact=True).click()
    page.get_by_placeholder("@账号名",exact=True).fill("@模拟新增账号")
    page.get_by_role("button",name="添加",exact=True).click()
    expect(page.locator(".web-focused")).to_have_attribute("aria-label","微信视频号浏览器")
    expect(page.locator(".web-focused option:checked")).to_contain_text("@模拟新增账号")
    expect(page.locator(".web-focused").get_by_text("登录并关联",exact=True)).to_be_enabled()
    assert not errors, errors
    print("Browser management, mixed preflight and manual handoff passed")

if __name__=="__main__":
    with sync_playwright() as pw:
        browser=pw.chromium.launch(channel="msedge")
        run(browser.new_page(),sys.argv[1] if len(sys.argv)>1 else "http://localhost:5173")
        browser.close()
