"""Local mock only. No social sites, messages or real uploads."""
import os
from pathlib import Path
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
      let job=null,result=null,minutes=0,alert="",work=[];
      window.webPreferred=true;
      window.linked=false;
      window.weibo=null;window.second=null;
      const samples=["12,561","11,908"].map((fans,i)=>({
          scope:"账号主页 · 当前累计",at:Date.now()-i*86400000,automatic:true,metrics:{"粉丝":fans,"关注":"53"}
      }));
      window.reads=0;
      const msg="小红书 · 登录已失效";
      host.invoke=async(cmd,args)=>{
        if(cmd==='loop_publish_post'||cmd==='loop_schedule_posts')throw Error('submission disabled');
        if(cmd==='loop_check_post')window.checked.push(args.post);
        if(cmd==='loop_browser'){
          const a=args.action;
          if(a.op==='alerts')return alert?[alert]:[];
          if(a.op==='list'){
            const data=await old(cmd,args);
            return {...data,installed:true,jobs:job?[job]:[],results:result?[result]:[],work,
              publishRoutes:{a2:window.webPreferred?{channel:"browser",binding:"demo-web",reason:"手机正在接管"}:{channel:"phone",reason:"手机可用"}},
              bindings:[...(window.linked?data.bindings.map(b=>({...b,...window.separated,intervalMin:minutes,samples,alert,detail:alert||b.detail})):[]),...(window.weibo?[window.weibo]:[]),...(window.second?[window.second]:[])]};
          }
          if(a.op==='research'){
            if(a.urls.length!==2||a.overseas||!a.goal)throw Error("wrong research");
            work=a.urls.map((url,i)=>({id:"public"+i,account:"site"+i,handle:url,platform:"web",
              goal:a.goal,state:i?"done":"waiting",updated:Date.now(),activeMs:500,cost:0.01,
              revision:1,stepCount:2,summary:i?"页面数据已收集":"网页需要核对",reason:"公开网页使用独立浏览环境"}));
            return work.map(w=>w.id);
          }
          if(a.op==='workStart'){
            if(a.request.channel!=="browser"||a.request.account!=="a2")throw Error("wrong account");
            work=[{id:"w1",account:"a2",binding:"demo-web",platform:"xhs",handle:"@小鹿的厨房",
              goal:a.request.goal,state:"running",updated:Date.now(),activeMs:0,cost:0,stepCount:2,
              revision:1,reason:"按你指定的方式执行",lastStep:"筛选近 7 天"}];
            return {workId:"w1"};
          }
          if(a.op==='workSteps'&&window.delaySteps) {
            await new Promise(resolve=>{window.releaseSteps=resolve});
            if(window.stepFailure)throw Error("步骤加载失败");
            if(window.noSteps)return [];
          }
          if(a.op==='workSteps')return [{at:Date.now(),label:"已核对账号",detail:"近 7 天"},{at:Date.now(),label:"筛选",detail:"复用已验证步骤"}];
          if(a.op==='workControl'){
            if(a.id!==work[0].id||a.revision!==work[0].revision)throw Error("stale action");
            if(a.control==="view")throw Error("原页面已关闭");
            work[0].state={hold:"held",resume:"running",pause:"paused",stop:"stopped"}[a.control];
            work[0].revision++;
            return null;
          }
          if(a.op==='watch'){
            if(["bilibili","channels"].includes(a.platform))return window.creatorProbe;
            if(a.platform==="xhs" && a.profile===1)return window.reviewProbe||{status:"online",identity:"第二个账号",displayName:"小鹿分店"};
            if(a.platform==="weibo")return {status:"online",identity:"1234567890",displayName:"微博演示作者"};
            if(!window.actions.includes("open"))return {status:"closed"};
            return window.reads++?{status:"online",identity:"演示账号",displayName:"测试小鹿"}:{status:"expired"};
          }
          if(a.op==="add" && a.platform==="xhs")window.second={...a,id:"second",accountId:"second",standalone:true,
            valid:true,health:"expired",intervalMin:0,samples:[{...samples[0],metrics:{"粉丝":"921"}}]};
          else if(a.op==="add")window.weibo={...a,id:"new-web",accountId:"new-web",standalone:true,
            valid:true,health:"online",intervalMin:0,samples:[]};
          window.actions.push(a.op);
          if(a.op==="correctXhsIdentity"){
            if(a.id!==window.second.id||a.previous!==window.second.identity||a.identity!==window.reviewProbe.identity)throw Error("wrong review");
            if(window.reviewFail)throw Error("请刷新创作首页后重新识别");
            Object.assign(window.second,{health:"online",identity:a.identity});
          }
          if(a.op==='probe')return {identity:"演示账号"};
          if(a.op==='bind'){window.binding=a;window.linked=true;}
          if(a.op==='separate')window.separated={accountId:a.id,handle:a.handle,standalone:true};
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
      window.enqueue=()=>{ job={task:'fixture',handle:'@小鹿的厨房',platform:'xhs',attempted:false,post:window.checked.find(x=>x.browserBinding==="demo-web")} };
    }""")
    page.evaluate("window.__mockEmit('loop://changed', null)")
    page.locator('.rail [data-management]').click()
    def switch(tab):
        page.locator(".manager-head").get_by_role("button", name=tab, exact=True).click()
    page.locator(".acctlist").get_by_text("@树语",exact=True).click()
    page.locator(".browser-account").get_by_text("关联浏览器",exact=True).click()
    expect(page.get_by_label("小红书手机账号")).to_have_value("shuyu")
    row=page.locator(".web-settings")
    row.get_by_label("小红书手机账号").select_option("a2")
    row.get_by_text("打开小红书登录",exact=True).click()
    expect(row.get_by_text("身份一致，关联",exact=True)).to_be_disabled()
    expect(row.locator(".web-readout")).to_contain_text("演示账号")
    expect(row.locator(".web-readout")).to_contain_text("测试小鹿")
    expect(row.get_by_text("切回小红书官网")).to_have_count(0)
    row.get_by_text("身份一致，关联",exact=True).click()
    expect(row.get_by_text("打开后台",exact=True)).to_be_visible()
    assert page.evaluate("window.binding")==dict(op="bind",platform="xhs",profile=0,identity="演示账号",account="a2")
    page.keyboard.press("Escape")
    switch("账号")
    page.locator(".acctlist").get_by_text("@树语",exact=True).click()
    expect(page.locator(".browser-account")).to_contain_text("当前账号未关联")
    expect(page.locator(".browser-account .web-metrics")).to_have_count(0)
    page.locator(".acctlist").get_by_text("@小鹿的厨房",exact=True).click()
    expect(page.locator(".browser-account")).to_contain_text("演示账号 · 已核验")
    expect(page.locator(".browser-account .web-metrics")).to_contain_text("12,561")
    page.locator(".browser-account .web-metrics summary").click()
    expect(page.get_by_text("粉丝 11,908",exact=False)).to_be_visible()
    switch("App")
    page.locator('.binding-filters button[title="小红书"]').click()
    expect(page.locator(".browser-account")).to_contain_text("@小鹿的厨房 · 演示账号")
    expect(page.locator(".browser-account .web-metrics")).to_contain_text("12,561")
    expect(page.locator(".binding-accounts")).to_contain_text("浏览器")
    expect(page.locator('.binding-accounts [data-source="browser"]')).to_contain_text("演示账号")
    expect(page.locator('.binding-accounts [data-source="phone"]')).to_have_count(3)
    expect(page.locator(".binding-apps")).to_contain_text("3 个账号 · 4 条绑定")
    page.locator(".browser-account").get_by_text("管理浏览器",exact=True).click()
    env=page.locator(".web-env")
    expect(row).to_contain_text("演示账号")
    page.keyboard.press("Escape")
    expect(page.locator(".binding-accounts")).to_be_visible()
    switch("浏览器")
    expect(env.locator(".web-card")).to_have_count(14)
    for name, label, status, hint in [("B站","B站 UID","needsSpace","右上角头像"),
                                      ("微信视频号","视频号 ID","unknown","视频号助手")]:
        page.evaluate("status=>window.creatorProbe={status}",status)
        env.get_by_role("button",name=name+"浏览器",exact=True).click()
        expect(row.locator(".web-readout")).to_contain_text(hint)
        save=row.get_by_text("确认添加浏览器账号",exact=True)
        expect(save).to_be_disabled()
        page.evaluate("window.creatorProbe={status:'challenge'}")
        row.get_by_role("button",name="重新识别账号").click()
        expect(row.locator(".web-readout")).to_contain_text("完成验证")
        expect(save).to_be_disabled()
        page.evaluate("window.creatorProbe={status:'online',identity:'123456',displayName:'测试作者'}")
        page.evaluate("window.dispatchEvent(new Event('focus'))")
        expect(row.locator(".web-readout")).to_contain_text(label+" 123456")
        expect(row.get_by_placeholder("测试作者")).to_be_visible()
        expect(save).to_be_enabled()
        page.keyboard.press("Escape")
        expect(row).to_have_count(0)
    expect(env.locator(".web-card[data-linked=true]")).to_contain_text("12,561")
    research=env.locator(".ww-research")
    research.get_by_text("研究公开网页",exact=True).click()
    research.get_by_label("研究目标").fill("对照两个网页的时间范围")
    urls=research.get_by_label("公开网址")
    urls.fill("\n".join("https://example.test/"+str(i) for i in range(9)))
    expect(research.get_by_role("alert")).to_contain_text("最多 8 页")
    urls.fill("https://example.test/1\nhttps://example.test/2\nhttps://example.test/1")
    research.get_by_label("研究网络").select_option("global")
    start=research.get_by_role("button",name="开始研究 · 2 页")
    expect(start).to_be_disabled()
    research.get_by_label("研究网络").select_option("cn")
    start.click()
    expect(research.locator(".ww-row")).to_have_count(2)
    expect(research).to_contain_text("网页需要核对")
    expect(research).to_contain_text("页面数据已收集")
    page.locator('.rail [title="今天"]').click()
    expect(page.locator(".ww:visible")).to_contain_text("网页需要核对")
    page.get_by_role("button",name="任务与记录",exact=True).click()
    expect(page.locator(".ww:visible")).to_contain_text("网页需要核对")
    page.locator('.rail [data-management]').click()
    switch("浏览器")
    expect(research).to_contain_text("页面数据已收集")
    env.get_by_text("网络设置 · 海外待配置").click()
    expect(env.get_by_text("国内环境",exact=True)).to_be_visible()
    expect(env).to_contain_text("系统 VPN")
    expect(env.get_by_text("海外环境",exact=True)).to_be_visible()
    expect(env.get_by_role("button",name="测试连接")).to_be_disabled()
    page.keyboard.press("Escape")
    env.get_by_role("button",name="小红书浏览器").click()
    env.get_by_text("分析后台数据",exact=True).click()
    expect(env.get_by_role("button",name="开始分析")).to_be_disabled()
    env.get_by_label("网页任务目标").fill("查看近 7 天数据")
    env.get_by_role("button",name="开始分析").click()
    web=env.locator(".ww")
    expect(web).to_contain_text("筛选近 7 天")
    web.get_by_text("查看现场",exact=True).click()
    expect(web).to_contain_text("原页面已关闭")
    web.get_by_text("接管网页",exact=True).click()
    web.get_by_text("取消",exact=True).click()
    expect(web).to_contain_text("执行中")
    web.get_by_text("接管网页",exact=True).click()
    web.get_by_text("确认接管",exact=True).click()
    expect(web).to_contain_text("你在接管")
    page.keyboard.press("Escape")
    env.get_by_role("button",name="小红书浏览器").click()
    web.get_by_text("交还并继续",exact=True).click()
    web.get_by_text("暂停",exact=True).click()
    web.get_by_text("重新核对并继续",exact=True).click()
    web.get_by_text("执行步骤",exact=False).click()
    expect(web.locator("ol")).to_contain_text("已核对账号")
    web.get_by_text("下一步",exact=True).click()
    expect(web.locator(".ww-replay")).to_contain_text("复用已验证步骤")
    web.get_by_text("回放步骤",exact=True).click()
    expect(web.locator(".ww-replay")).to_contain_text("第 1 / 2 步")
    web.get_by_text("暂停回放",exact=True).click()
    size=page.viewport_size
    light=page.locator(".loop").evaluate("el=>el.classList.contains('light')")
    for is_light,width in [(True,1000),(False,800)]:
        page.locator(".loop").evaluate("(el,b)=>el.classList.toggle('light',b)",is_light)
        page.set_viewport_size(dict(width=width,height=780))
        replay=web.get_by_text("回放步骤",exact=True)
        expect(replay).to_be_visible()
        replay.hover()
        expect(web.get_by_text("上一步",exact=True)).to_be_disabled()
        assert web.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
        if os.getenv("LOOP_SCREENSHOTS"):
            web.screenshot(path=Path(os.environ["LOOP_SCREENSHOTS"])/("steps-light.png" if is_light else "steps-dark.png"))
        web.get_by_text("收起步骤",exact=False).click()
        page.evaluate("Object.assign(window,{delaySteps:true,stepFailure:true,noSteps:false,releaseSteps:null});void 0")
        web.get_by_text("执行步骤",exact=False).click()
        expect(web).to_contain_text("正在读取步骤")
        page.evaluate("window.releaseSteps()")
        expect(web.get_by_role("alert")).to_contain_text("步骤加载失败")
        page.evaluate("window.stepFailure=false;window.noSteps=true;window.releaseSteps=null")
        web.get_by_text("重试",exact=True).click()
        page.wait_for_function("!!window.releaseSteps")
        page.evaluate("window.releaseSteps()")
        expect(web).to_contain_text("暂无可查看的步骤")
        web.get_by_text("收起步骤",exact=False).click()
        page.evaluate("window.delaySteps=false")
        web.get_by_text("执行步骤",exact=False).click()
    page.locator(".loop").evaluate("(el,b)=>el.classList.toggle('light',b)",light)
    page.set_viewport_size(size)
    web.get_by_text("停止",exact=True).click()
    web.get_by_text("确认停止",exact=True).click()
    expect(web).to_contain_text("已停止")
    env.get_by_text("登录检查和数据采集",exact=False).click()
    env.get_by_label("小红书检查频率").select_option("60")
    env.get_by_role("button",name="立即采集").click()
    row.get_by_text("返回",exact=True).click()
    env.get_by_role("button",name="立即检查").click()
    page.keyboard.press("Escape")
    page.get_by_role("button",name="浏览器提醒",exact=False).click()
    env.get_by_role("button",name="小红书浏览器").click()
    env.get_by_role("button",name="知道了").click()
    expect(page.get_by_role("button",name="浏览器提醒",exact=False)).to_have_count(0)
    profiles=row.get_by_label("切换登录账号")
    profiles.select_option("1")
    expect(row.locator(".web-readout")).to_contain_text("第二个账号")
    expect(row.get_by_label("小红书手机账号")).to_have_value("")
    row.get_by_text("确认添加浏览器账号",exact=True).click()
    expect(row.get_by_text("小鹿分店",exact=True)).to_be_visible()
    assert page.evaluate("window.second.profile")==1
    profiles.select_option("0")
    expect(row.get_by_text("演示账号",exact=True)).to_be_visible()
    profiles.select_option("1")
    expect(row.get_by_text("小鹿分店",exact=True)).to_be_visible()
    profiles.select_option("0")
    env.get_by_role("button",name="打开后台").click()
    expect(env.get_by_role("button",name="重新识别账号")).to_be_visible()
    page.keyboard.press("Escape")
    filters=env.get_by_label("平台筛选")
    filters.get_by_text("已登录",exact=True).click()
    expect(env.locator(".web-card")).to_have_count(1)
    expect(env.locator(".web-card")).to_contain_text("演示账号")
    filters.get_by_text("需处理",exact=True).click()
    expect(env.locator(".web-card")).to_have_count(1)
    expect(env.locator(".web-card")).to_contain_text("登录过期")
    expect(env.locator(".web-card")).to_contain_text("921")
    env.locator(".web-card").click()
    expect(profiles).to_have_value("1")
    expect(row.locator(".web-metrics")).not_to_contain_text("12,561")
    page.keyboard.press("Escape")
    page.evaluate("""() => {window.second.health="mismatch";window.__mockEmit("loop://changed",null)}""")
    expect(env.locator(".web-card")).to_contain_text("网页待核对")
    env.locator(".web-card").click()
    expect(row).to_contain_text("此环境保存的「第二个账号」")
    page.evaluate("window.reviewProbe={status:'ambiguous'}")
    row.get_by_text("核对小红书号",exact=True).click()
    expect(row.locator(".web-readout")).to_contain_text("多个账号")
    confirm=row.get_by_text("确认是同一账号，更新小红书号",exact=True)
    expect(confirm).to_have_count(0)
    page.evaluate("window.reviewProbe={status:'mismatch',identity:'store2026',displayName:'小鹿分店'}")
    row.get_by_text("重新识别账号",exact=True).click()
    expect(row.locator(".web-readout")).to_contain_text("第二个账号")
    expect(row.locator(".web-readout")).to_contain_text("store2026")
    for is_light,width in [(True,1000),(False,800)]:
        page.locator(".loop").evaluate("(el,b)=>el.classList.toggle('light',b)",is_light)
        page.set_viewport_size(dict(width=width,height=780))
        confirm.hover()
        assert row.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
        if os.getenv("LOOP_SCREENSHOTS"):
            row.screenshot(path=Path(os.environ["LOOP_SCREENSHOTS"])/("review-light.png" if is_light else "review-dark.png"))
    page.locator(".loop").evaluate("(el,b)=>el.classList.toggle('light',b)",light)
    page.set_viewport_size(size)
    row.get_by_text("返回",exact=True).click()
    assert page.evaluate("window.second.identity")=="第二个账号"
    row.get_by_text("核对小红书号",exact=True).click()
    page.evaluate("window.reviewFail=true")
    confirm.click()
    expect(row).to_contain_text("请刷新创作首页")
    assert page.evaluate("window.second.identity")=="第二个账号"
    page.evaluate("window.reviewFail=false")
    confirm.click()
    expect(row).to_contain_text("小红书号已更新为 store2026")
    expect(row.locator(".web-monitor")).to_contain_text("921")
    expect(profiles).to_have_value("1")
    expect(confirm).to_have_count(0)
    page.keyboard.press("Escape")
    page.evaluate("""() => {window.second.health="expired";window.__mockEmit("loop://changed",null)}""")
    expect(env.locator(".web-card")).to_contain_text("登录过期")
    page.locator(".rail").get_by_text("运营",exact=True).click()
    overview=page.locator(".ops-web")
    expect(overview).to_contain_text("12,561")
    expect(overview).to_contain_text("921")
    overview.get_by_text("小红书 · 小鹿分店",exact=True).click()
    expect(page.locator(".browser-account .web-metrics")).to_contain_text("921")
    expect(page.locator(".browser-account .web-metrics")).not_to_contain_text("12,561")
    switch("账号")
    page.locator(".manager-head").get_by_text("添加账号").click()
    page.locator(".web-method").get_by_text("浏览器").click()
    page.locator(".web-picker").get_by_text("微博",exact=True).click()
    expect(row.locator(".web-readout")).to_contain_text("1234567890")
    expect(row.locator(".web-readout")).to_contain_text("微博演示作者")
    row.get_by_placeholder("微博演示作者").fill("独立微博")
    row.get_by_text("确认添加浏览器账号").click()
    expect(row.get_by_text("独立微博",exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    switch("账号")
    page.locator(".acctlist").get_by_text("独立微博").click()
    expect(page.locator(".browser-account")).to_contain_text("1234567890")
    switch("App")
    expect(page.locator('.binding-accounts [data-source="browser"]').get_by_text("独立微博")).to_be_visible()
    xs=page.locator(".binding-apps .app-mark").evaluate_all("els=>els.map(el=>el.getBoundingClientRect().left)")
    assert len(xs)>1 and max(xs)-min(xs)<1,xs
    page.locator('.rail [title="全平台分发"]').click()
    ui=page.locator(".bc-space")
    def click(name):
        ui.get_by_role("button",name=name).first.click()
    ui.get_by_label("原稿正文").fill("浏览器测试")
    click("发布范围")
    click("全选可用账号")
    click("应用发布范围")
    route=ui.get_by_label("@小鹿的厨房发布方式")
    expect(route).to_have_value("auto")
    expect(ui.get_by_text("手机正在接管",exact=True)).to_be_visible()
    click("检查并发布")
    expect(ui.locator(".bc-check-row")).to_have_count(5)
    assert any(p["accountIds"]==["a2"] and p.get("browserBinding")=="demo-web" for p in page.evaluate("checked"))
    click("返回修改")
    route.select_option(label="手机")
    page.evaluate("checked.length=0")
    click("检查并发布")
    expect(ui.locator(".bc-check-row")).to_have_count(5)
    assert any(p["accountIds"]==["a2"] and not p.get("browserBinding") for p in page.evaluate("checked"))
    click("返回修改")
    page.evaluate("checked.length=0")
    route.select_option(label="国内浏览器")
    expect(ui.get_by_label("独立微博发布方式")).to_be_disabled()
    click("检查并发布")
    expect(ui.locator(".bc-check-row")).to_have_count(5)
    posts=page.evaluate("checked")
    assert {(p["accountIds"][0],p.get("browserBinding")) for p in posts if p.get("browserBinding")}=={("a2","demo-web"),("second","second"),("new-web","new-web")},posts
    click("返回修改")
    page.evaluate("enqueue()")
    page.locator('.rail [data-management]').click()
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
    assert page.evaluate("actions")==["open","bind","schedule","collect","check","acknowledge","add","open",
        "open","open","correctXhsIdentity","correctXhsIdentity","add","prepare","fill","resolve","recover","confirmLink"]
    page.locator('.rail [data-management]').click()
    switch("App")
    page.locator('.binding-accounts [data-source="browser"]').filter(has_text="演示账号").click()
    row.get_by_text("分为两个账号",exact=True).click()
    row.get_by_placeholder("演示账号").fill("另一位作者")
    row.get_by_text("确认分开",exact=True).click()
    expect(row.get_by_text("另一位作者",exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    switch("App")
    page.locator('.binding-filters button[title="小红书"]').click()
    expect(page.locator(".binding-apps")).to_contain_text("5 个账号 · 5 条绑定")
    expect(page.locator('.binding-accounts [data-source="browser"]')).to_have_count(2)
    expect(page.locator('.binding-accounts')).to_contain_text("另一位作者")
    expect(page.locator('.binding-accounts')).to_contain_text("小鹿分店")
    expect(page.locator('.binding-accounts [data-source="phone"]')).to_have_count(3)
    # An installation without any phone can start in the browser and publish there.
    page.evaluate("""() => {
      const host=window.__TAURI_INTERNALS__,old=host.invoke;
      window.weibo=null;window.second=null;
      window.linked=false;
      host.invoke=async(cmd,args)=>{
        if(cmd==="loop_phones")return [];
        if(cmd==="loop_today")return {...await old(cmd,args),accounts:[],asks:[],drafts:[]};
        return old(cmd,args);
      };
      window.__mockEmit("loop://changed",null)
    }""")
    page.locator('.rail [title="今天"]').click()
    page.get_by_text("用浏览器添加账号",exact=True).click()
    page.get_by_role("button",name="微博浏览器",exact=True).click()
    row.get_by_text("确认添加浏览器账号").click()
    expect(row.get_by_text("独立浏览器账号",exact=False)).to_be_visible()
    assert page.evaluate("window.weibo.handle")=="微博演示作者"
    page.keyboard.press("Escape")
    switch("账号")
    page.locator(".acctlist").get_by_text("微博演示作者",exact=True).click()
    expect(page.locator(".browser-account")).to_contain_text("1234567890")
    page.locator('.rail [title="今天"]').click()
    expect(page.locator('.rail [title="账号"]')).to_be_visible()
    assert not errors, errors
    print("Browser management, mixed preflight and manual handoff passed")

if __name__=="__main__":
    with sync_playwright() as pw:
        browser=pw.chromium.launch(channel="msedge")
        run(browser.new_page(),sys.argv[1] if len(sys.argv)>1 else "http://localhost:5173")
        browser.close()
