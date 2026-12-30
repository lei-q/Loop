"""Playwright paths for the two sidebar shortcuts and the two task checklists. Local Vite mock only."""
import sys
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright


def run(page, base):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(6000)
    loc = page.locator
    sheet = loc(".sbox")
    submit = sheet.locator(".sft .pri")

    def visit(extra=""):
        page.goto(base.rstrip("/") + "/?mock&sma=ready&keys=0&devices=none" + extra)
        loc(".rail").wait_for()
        assert page.evaluate("!!window.__mockEmit")

    def click(text, within=sheet):
        within.get_by_text(text, exact=True).click()

    def phone():
        if not loc(".ph.add").count():
            loc(".dock-trigger").click()
        loc(".ph.add").click()

    def scan(devices):
        page.evaluate("devices=>window.__mockDevices(devices)", devices)
        click("重新查找")

    def shot(node, name):
        node.screenshot(path="tmp/loop-" + name + ".png", animations="disabled")
        assert node.evaluate("el => el.scrollWidth <= el.clientWidth + 1")

    visit()
    phone()
    expect(submit).to_be_disabled()
    click("如何打开 USB 调试？")
    expect(sheet).to_contain_text("版本号")
    click("收起指引")
    scan("unauth")
    expect(sheet).to_contain_text("解锁手机")
    expect(submit).to_be_disabled()
    scan("offline")
    expect(sheet).to_contain_text("已离线")
    scan("usb")
    expect(submit).to_be_enabled()
    expect(sheet.locator("input")).to_have_count(0)
    click("改名")
    sheet.get_by_label("手机名称").fill("工作机")
    click("完成")
    expect(sheet).to_contain_text("工作机")
    click("改名")
    sheet.get_by_label("手机名称").clear()
    click("完成")
    submit.hover()
    shot(sheet, "phone-ready")
    submit.click()
    expect(submit).to_be_disabled()
    expect(loc(".pi2.on")).to_contain_text("PFTM20")
    phone()
    expect(sheet).to_contain_text("用数据线连接")
    page.keyboard.press("Escape")
    expect(sheet).to_have_count(0)
    print("PASS USB discovery, help, authorization, offline, add, duplicate filtering")

    visit()
    loc(".theme-trigger").click()
    phone()
    sample = [{"model": "Pixel " + n, "serial": "test-" + n, "state": "device", "online": True} for n in "12"]
    scan(sample)
    expect(sheet.locator(".connect-device")).to_have_count(2)
    expect(submit).to_be_disabled()
    click("Pixel 2")
    click("海外")
    sheet.get_by_label("手机名称").fill("海外运营")
    scan(sample[:1])
    expect(sheet).to_contain_text("所选手机已断开")
    expect(submit).to_be_disabled()
    scan(sample)
    expect(sheet.locator(".connect-device[aria-pressed=true]")).to_contain_text("Pixel 2")
    shot(sheet, "phone-many")
    click("无线连接")
    address = sheet.get_by_label("连接地址",exact=True)
    address.fill("invalid")
    submit.click()
    expect(sheet.locator("[role=alert]")).to_be_visible()
    click("自动查找")
    expect(sheet.get_by_label("手机名称")).to_have_value("海外运营")
    expect(sheet.get_by_text("海外", exact=True)).to_have_attribute("aria-pressed", "true")
    click("无线连接")
    expect(address).to_have_value("invalid")
    sheet.locator(".phone-setup .btn").first.click()
    expect(address).to_have_value("192.168.1.23:5555")
    submit.click()
    expect(loc(".pi2.on")).to_contain_text("海外运营")
    phone()
    click("云手机")
    sheet.get_by_placeholder("Access Key（AK）").fill("test")
    sheet.get_by_placeholder("Secret Key（SK）").fill("test")
    click("保存密钥")
    sheet.get_by_label("vmaos 云机编号").fill("P10001")
    submit.click()
    expect(loc(".pi2.on")).to_contain_text("P10001")
    print("PASS multiple phones, disconnect, saved input, retry, Wi-Fi and cloud")

    visit()
    loc(".addsp").click()
    ops = sheet.locator('[data-space="ops"]')
    expect(sheet.locator(".space-scenes button")).to_have_count(12)
    ops.locator(".space-scenes button").first.hover()
    shot(sheet, "spaces")
    ops.get_by_label("移除社媒运营").click()
    expect(ops).to_contain_text("暂停")
    click("取消", ops)
    ops.get_by_label("移除社媒运营").click()
    click("确认移除", ops)
    expect(loc('.rail [title="社媒运营"]')).to_have_count(0)
    page.evaluate("""()=>{
        const host=window.__TAURI_INTERNALS__, orig=host.invoke;
        let fail=true;
        host.invoke=(cmd,args)=>{
          if(cmd==='loop_set_space' && fail){fail=false;return Promise.reject("测试失败")}
          return orig(cmd,args)
        };
    }""")
    click("添加空间", ops)
    expect(sheet.get_by_role("alert")).to_contain_text("添加失败")
    click("添加空间", ops)
    expect(ops.locator(".space-scenes button")).to_have_count(3)
    page.keyboard.press("Escape")
    page.set_viewport_size({"width": 980, "height": 720})
    loc(".theme-trigger").click()
    for space, checks in {
        "ops": [('.ops-nav [aria-current]', "横向对比"), ('.ops-back', "数据监测"), ('.ops-nav [aria-current]', "运营日历")],
        "creative": [('dialog[open]', "收录创意"), ('.idea-tools .on', "全部"), ('.idea-tools .on', "精选")],
        "business": [('.business [aria-current]', title) for title in ("会话", "联系人", "跟进日程")],
        "broadcast": [('.bc-space h1', title) for title in ("准备帖子", "草稿箱", "发布记录")],
    }.items():
        for i, (selector, text) in enumerate(checks):
            loc(".addsp").click()
            if space == "ops" and i == 0:
                shot(sheet, "spaces-narrow")
            sheet.locator('[data-space="' + space + '"] .space-scenes button').nth(i).click()
            expect(loc(selector).first).to_contain_text(text)
            if selector == "dialog[open]":
                page.keyboard.press("Escape")
            loc(".return-line button").click()
            expect(loc('.loop[data-page="today"]')).to_be_visible()
    print("PASS space removal, retry, 12 shortcuts and back")

    visit()
    loc('.rail [title="对话"]').click()
    click("搜周末去哪儿", loc(".cl"))
    plan = loc(".plan")
    expect(plan.locator("li")).to_have_count(3)
    expect(plan).to_contain_text("已完成 1/3")
    shot(plan, "plan")
    click("查看结果", plan)
    expect(plan.locator(".plan-note")).to_be_visible()
    loc(".plan-h").click()
    expect(loc(".plan-l")).to_be_hidden()
    loc(".plan-h").press("Enter")
    expect(loc(".plan-l")).to_be_visible()
    page.evaluate("""()=>{
        const host=window.__TAURI_INTERNALS__, orig=host.invoke;
        window.failPlan=true;
        host.invoke=(cmd,args)=>{
          if(cmd==='loop_thread_plan' && args.threadId==='t3') {
            if(window.failPlan)return Promise.reject("test");
            return Promise.resolve(Array.from({length:12},(_,i)=>({
              seq:i+1,text:i===10?"核实发布结果":"整理素材"+i,
              note:i===10?"请检查网络连接":"",status:i===10?"failed":i===11?"todo":i===0?"skipped":"done"
            })));
          }
          return orig(cmd,args)
        };
        window.__mockEmit('loop://changed',null)
    }""")
    expect(loc(".plan-error")).to_be_visible()
    page.evaluate("window.failPlan=false")
    click("重试", loc(".plan-error"))
    expect(plan).to_contain_text("已完成 9/12 · 跳过 1 · 失败 1")
    expect(plan.locator(".failed")).to_be_in_viewport()
    shot(plan, "plan-failed")
    click("下周发布计划", loc(".cl"))
    expect(plan).to_have_count(0)
    loc(".canvas-trigger").click()
    loc(".canvas-pop button").filter(has_text="任务进度").click()
    desk = loc("[data-panel=tasks]")
    expect(desk.locator(".desk-task").first).to_be_visible()
    page.evaluate("""()=>{
      window.job=status=>window.__mockEmit('loop://computer-task',{
        id:'summary',threadId:'t2',goal:'整理本周内容摘要',status,createdAt:Date.now(),
        endedAt:status==='running'?null:Date.now(),steps:['读取文档','检查格式']});
      window.job('running')
    }""")
    item = desk.locator('[data-material="computer:summary"]')
    expect(item).to_contain_text("进行中")
    assert "检查格式" not in item.inner_text()
    item.locator("summary").click()
    expect(item.locator(".desk-actions")).to_be_visible()
    item.locator("summary").click()
    page.evaluate("window.job('done')")
    expect(item).to_contain_text("已完成")
    desk.locator(".desk-jump").click()
    expect(item).to_be_in_viewport()
    shot(desk, "tasks")
    run = desk.locator('.desk-task.done[data-material^="run:"]').first
    key = run.get_attribute("data-material")
    page.evaluate("""key=>window.__mockEmit("loop://errand",{
      id:"duplicate",threadId:"t3",phoneId:"A",runId:key.slice(4),
      goal:"核对最近一次执行",status:"done",steps:[],endedAt:Date.now()
    })""", key)
    expect(desk.locator('[data-material="phone:duplicate"]')).to_have_count(1)
    expect(desk.locator('[data-material="' + key + '"]')).to_have_count(0)
    assert not errors, errors
    print("PASS progress, failure, skipped, retry, topic switch and desktop checklist")


if __name__ == "__main__":
    url = sys.argv[1]
    assert urlparse(url).hostname in ("localhost", "127.0.0.1")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        try:
            run(page, url)
        except Exception:
            page.screenshot(path="tmp/loop-path-error.png")
            raise
        finally:
            browser.close()
