"""Local Playwright journey checks. Only the built-in mock host may be used."""
import sys
from playwright.sync_api import sync_playwright, expect


def run(p, base):
    errors = []
    p.set_default_timeout(4500)
    p.on("pageerror", lambda e: errors.append(str(e)))
    l = p.locator

    def start(query="", mobile=False):
        p.goto(base.rstrip("/") + ("/mobile.html" if mobile else "/") + "?mock" + query)
        l(".m-tabs" if mobile else ".rail,.setup").first.wait_for(timeout=15000)
        assert p.evaluate("!!window.__mockEmit"), "mock host required"

    def hit(text, scope="body"):
        l(scope).get_by_text(text, exact=True).first.click()

    def rail(title):
        direct = l(".rail button.it").filter(has_text=title)
        if direct.count():
            direct.first.click()
            return
        # Spaces share one menu in the current rail. Keep the helper compatible
        # with the older individual-space buttons used by earlier fixtures.
        l(".space-menu-trigger").click()
        l(".space-menu-item").filter(has_text=title).first.click()

    def esc():
        p.keyboard.press("Escape")

    def view(name):
        hit(name, ".manager-head .seg")
        expect(l(".rail [data-management]")).to_have_attribute("title", name)

    start("&reply-colors")
    expect(l("#todo-a2")).to_contain_text("3 项＋1 条回复")
    rail("对话")
    hit("核对发布安排", ".main")
    hit("定稿与分发")
    hit("小红书 · @小鹿的厨房", ".draft-sheet")
    hit("确认原稿，去分发")
    expect(l(".bc-space")).to_contain_text("核对发布 · 1")
    expect(l(".bc-scope-summary")).to_contain_text("同人设还有 1 个可选")
    hit("发布范围 · 1")
    expect(l(".bc-scope-dialog input:checked")).to_have_count(1)
    esc()
    hit("查看原稿对话")
    expect(l(".chat-drawer")).to_be_visible()
    esc()
    hit("核对发布 · 1")
    l(".bc-check-row input").first.uncheck()
    expect(l("dialog[open] .bc-dialog-foot .primary")).to_be_disabled()
    l(".bc-check-row input").first.check()
    expect(l("dialog[open] .bc-dialog-foot .primary")).to_be_disabled()
    hit("返回修改")
    print("PASS 单号原稿导入、范围变更后必须重检", flush=True)
    rail("账号")
    hit("@小鹿厨房日常", ".acctlist")
    l(".account-device-meta button").nth(1).click()
    expect(l(".device-source")).to_contain_text("@小鹿厨房日常")
    search = p.get_by_label("搜索管理对象")
    search.fill("小鹿")
    view("App")
    expect(search).to_have_value("")
    view("手机")
    expect(search).to_have_value("小鹿")
    search.fill("")
    expect(l(".device-overview")).to_be_visible()
    expect(l(".pd2 .asg")).to_have_count(0)
    link = l(".pd2 button").filter(has_text="个账号 ›").first
    count = int(link.inner_text().split()[0])
    link.click()
    expect(l(".scope-note")).to_contain_text(f"{count} 个账号")
    hit("查看全部账号", ".scope-note")
    expect(l(".scope-note")).to_have_count(0)
    view("手机")
    hit("网络与环境", ".tabs")
    l(".pi2:not(.on)").first.click()
    expect(l(".tabs .on")).to_have_text("网络与环境")
    view("账号")
    hit("@小鹿的厨房", ".acctlist")
    l(".plain.callout").filter(has_text="4 件事").click()
    expect(l(".account-work")).to_contain_text("求酱汁配方")
    l(".tabs button").nth(1).click()
    expect(l(".tabs .badge")).to_have_text("1")
    expect(l(".account-work")).to_contain_text("确认内容和素材")
    expect(l(".main").get_by_text("确认内容和素材", exact=True)).to_have_count(1)
    hit("确认内容和素材", ".account-work")
    hit("选择平台与时间", ".account-work")
    expect(l(".bc-space")).to_contain_text("核对发布 · 1")
    expect(l(".bc-scope-summary")).to_contain_text("@小鹿的厨房")
    l(".return-line button").click()
    hit("人设与记忆", ".tabs")
    bio = l(".account-persona-card textarea").first
    bio.fill("未保存人物背景")
    hit("讨论账号")
    expect(l(".chat-drawer")).to_be_visible()
    expect(bio).to_be_visible()
    hit("展开对话", ".chat-drawer-head")
    l(".return-line button").click()
    expect(bio).to_have_value("未保存人物背景")
    hit("放弃修改")
    print("PASS 设备、审核、讨论与人设返回", flush=True)
    hit("概况", ".tabs")
    expect(l(".tb .quick-entry")).to_have_count(0)
    p.keyboard.press("Control+n")
    expect(l(".intent-list")).to_have_count(0)
    hit("讨论账号")
    composer = l(".chat-drawer [data-loop-composer]")
    composer.fill("/读数据")
    hit("读数据", ".chat-drawer .cpop-it")
    expect(l(".chat-drawer .cchip.skill")).to_contain_text("读数据")
    composer.fill("每天 09:00 帮我做小红书读数据")
    composer.press("Enter")
    expect(l(".execution")).to_contain_text("@小鹿的厨房")
    assert p.evaluate("window.__lastChat.skills.includes('xhs.read_stats')")
    hit("确认执行", ".execution")
    hit("查看本次安排", ".execution")
    expect(l("#progress .journey-target")).to_contain_text("@小鹿的厨房 · 读数据")
    expect(l("#progress .journey-target")).to_contain_text("09:00")
    failure_filter = p.get_by_role("checkbox", name="只看失败")
    failure_filter.check()
    expect(l("#progress .seg .on")).to_have_text("定时任务")
    hit("全部任务", "#progress .seg")
    expect(failure_filter).to_be_checked()
    picker = p.get_by_label("筛选工作账号")
    picker.select_option("a3")
    hit("恢复与管理")
    expect(l("#progress .journey-block")).to_contain_text("执行轨迹")
    rail("设置")
    rail("今天")
    expect(picker).to_have_value("a3")
    expect(l("#progress .seg .on")).to_have_text("全部任务")
    expect(failure_filter).to_be_checked()
    picker.select_option("")
    hit("日历", "#progress .seg")
    l("#progress button").filter(has_text="@小鹿的厨房 · 回评论").first.click()
    expect(l("#progress .journey-target")).to_contain_text("修改时间")
    l(".return-line button").click()
    expect(l("#progress .seg .on")).to_have_text("日历")
    print("PASS 计划回执、失败筛选、日历", flush=True)
    rail("账号")
    hit("管理浏览器")
    l(".web-settings").wait_for()
    esc()
    expect(l(".acctlist .on")).to_contain_text("@小鹿的厨房")
    view("浏览器")
    hit("添加账号", ".manager-head")
    expect(l(".web-method [aria-pressed=true]")).to_have_text("浏览器")
    esc()
    view("App")
    view("账号")
    rail("运营")
    hit("全部账号 · 横向对比")
    hit("按人设")
    hit("带这组数据讨论")
    expect(l(".chat-drawer")).to_contain_text("正在讨论 2 个账号")
    esc()
    expect(l(".ops-nav [aria-current]")).to_contain_text("横向对比")
    rail("创意")
    search = l(".main").get_by_role("searchbox")
    search.fill("海报")
    hit("飞书收录", ".main")
    hit("打开创意橱窗", ".main")
    expect(search).to_have_value("海报")
    print("PASS 绑定、分组讨论、创意筛选", flush=True)
    start()
    expect(l(".brief-sub")).to_contain_text("商务有 4 人待回复")
    l(".brief-sub").get_by_text("打开商务",exact=False).click()
    expect(l(".space-nav [aria-current]")).to_have_text("跟进日程")
    l(".return-line button").click()
    hit("去登录")
    l(".pip").wait_for()
    p.keyboard.press("Control+k")
    expect(l(".chat-drawer")).to_be_visible()
    esc()
    expect(l(".chat-drawer")).to_have_count(0)
    expect(l(".pip")).to_be_visible()
    p.get_by_label("输入到手机").first.focus()
    esc()
    expect(l(".pip")).to_be_visible()
    l('.pip button[title="关闭"]').first.click()
    expect(l(".pip")).to_have_count(0)
    expect(l(".tb-tools")).to_contain_text("交还")
    start("&first&signedIn")
    hit("先和 Loop 聊聊")
    rail("今天")
    expect(l(".main")).to_contain_text("接入第一个账号")
    expect(l(".setup")).to_have_count(0)
    print("PASS 逐层关闭、跳过接入", flush=True)
    start()
    p.evaluate("""()=>{
      const host=window.__TAURI_INTERNALS__,invoke=host.invoke;
      host.invoke=async(c,a)=>{
        const r=await invoke(c,a);
        if(c==='loop_scheduled_posts')return ['ghost','web1'].map((accountId,i)=>({
          id:'slot-'+i,accountId,plannedAt:Date.now()+3600000,publishZone:'Asia/Shanghai',title:'样例排期'+i}));
        if(c==='loop_browser'&&a.action.op==='list')return {...r,bindings:[...r.bindings,{
          id:'web1',accountId:'web1',identity:'001',standalone:true,valid:true,
          platform:'weibo',handle:'独立微博',samples:[],health:'online',detail:'已核验',intervalMin:0}]};
        if(c==='loop_account'&&r.account?.id==='a2')return {...r,contents:[...r.contents,{
          id:'legacy',accountId:'a2',status:'draft',title:'旧素材测试',body:'这是保留的旧正文',media:['missing.png']}]};
        return r;
      };
      window.__mockEmit('loop://changed',null)
    }""")
    hit("任务与记录", ".brief-sub")
    hit("已移除账号")
    expect(l(".management")).to_contain_text("原对象已移除")
    expect(l(".acctlist .on")).to_have_count(0)
    l(".return-line button").click()
    row = l("#progress .op-line").filter(has_text="样例排期1")
    expect(row).to_contain_text("独立微博")
    row.get_by_text("分发记录").click()
    expect(l(".bc-target")).to_contain_text("样例排期1")
    expect(l("#verify-w3")).to_contain_text("核实依据")
    expect(l("#verify-w3").get_by_text("已核实公开", exact=True)).to_be_disabled()
    l(".return-line button").click()
    rail("账号")
    hit("@小鹿的厨房", ".acctlist")
    l(".tabs button").nth(1).click()
    hit("用原素材重新起草")
    expect(l(".main")).to_contain_text("missing.png")
    hit("复制可用部分并补选素材")
    expect(p.get_by_label("原稿正文")).to_have_value("这是保留的旧正文")
    print("PASS 失效账号、独立浏览器排期、旧稿素材", flush=True)
    p.evaluate("localStorage.setItem('mock.hidden.ops','1')")
    start()
    rail("账号")
    hit("横向对比", ".main")
    esc()
    expect(l(".acctlist")).to_be_visible()
    hit("横向对比", ".main")
    hit("安装并继续横向对比")
    expect(l(".ops-nav [aria-current]")).to_contain_text("横向对比")
    print("PASS 取消安装和安装后继续", flush=True)
    start("&first&signedIn&reply-colors")
    p.evaluate("""()=>{
      const host=window.__TAURI_INTERNALS__,invoke=host.invoke;
      host.invoke=async(c,a)=>{
        if(c==='loop_browser'&&a.action.op==='list')return {installed:true,proxy:'',jobs:[],results:[],
          sites:[{id:'weibo',global:false}],bindings:[{id:'web1',accountId:'web1',identity:'001',standalone:true,
          valid:true,platform:'weibo',handle:'独立微博',samples:[],health:'online',detail:'已核验',intervalMin:0}]};
        return invoke(c,a)};
      window.__mockEmit('loop://changed',null)
    }""")
    rail("对话")
    hit("核对发布安排", ".main")
    hit("定稿与分发")
    hit("微博 · 独立微博 · 浏览器", ".draft-sheet")
    hit("确认原稿，去分发")
    expect(l(".bc-scope-summary")).to_contain_text("独立微博")
    print("PASS 仅浏览器原稿导入", flush=True)
    p.set_viewport_size({"width":390,"height":844})
    start(mobile=True)
    reply = p.get_by_label("修改回复").first
    reply.fill("未发送的新回复")
    hit("人工操作手机")
    expect(l(".m-live")).to_contain_text("交还这部手机")
    hit("关闭", ".m-live")
    hit("交还这部手机")
    expect(p.get_by_text("交还这部手机", exact=True)).to_have_count(0)
    hit("手机", ".m-tabs")
    hit("今天", ".m-tabs")
    expect(reply).to_have_value("未发送的新回复")
    expect(l(".m-page")).to_contain_text("已恢复未发送修改")
    p.evaluate("""()=>{
      const host=window.__TAURI_INTERNALS__,invoke=host.invoke;
      window.sent=0;
      host.invoke=async(c,a)=>{
        if(c==='loop_send_draft'){window.sent++;return}
        const r=await invoke(c,a);
        if(c==='loop_today')return {...r,drafts:r.drafts.map(d=>({...d,text:'新版原稿'}))};
        return r;
      }
    }""")
    reply.locator("..").get_by_text("发送",exact=True).click()
    expect(l(".m-page")).to_contain_text("原稿已变化")
    expect(reply.locator("..").get_by_text("发送",exact=True)).to_be_disabled()
    assert not p.evaluate("window.sent")
    print("PASS 手机交还、未发送修改、原稿冲突", flush=True)
    assert not errors, errors


if __name__ == "__main__":
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="msedge")
        try:
            run(browser.new_page(viewport={"width":1440,"height":900}), sys.argv[1])
        finally:
            browser.close()
