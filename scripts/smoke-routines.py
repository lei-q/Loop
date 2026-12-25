"""Use the mock desktop only. Run with python scripts/smoke-routines.py http://localhost:1420"""
import sys
from playwright.sync_api import sync_playwright, expect


def run(page, url):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(url.rstrip("/") + "/?mock&sma=ready")
    page.set_default_timeout(5000)
    sheet = page.locator(".sheet2")
    card = page.locator(".rt-card")
    table = page.locator(".rt-table")

    def click(text, scope=page):
        scope.get_by_text(text, exact=True).first.click()

    def confirm():
        click("确认应用", sheet)
        sheet.wait_for(state="detached")

    def board():
        return page.evaluate("window.__TAURI_INTERNALS__.invoke('loop_routines').then(b=>b.rows)")

    def send(text):
        composer = page.locator("[data-loop-composer]").first
        composer.fill(text)
        composer.press("Enter")
        expect(sheet).to_contain_text(text)

    def add(name):
        click("添加账号")
        sheet.get_by_role("button", name="小红书", exact=True).click()
        sheet.get_by_placeholder("@账号名", exact=True).fill(name)

    def bind():
        sheet.get_by_role("button", name="添加", exact=True).click()
        sheet.wait_for(state="detached")

    page.locator(".rail").wait_for()
    before = board()
    click("查看建议", page.locator(".rt-tip").first)
    expect(sheet).to_contain_text("同步资料")
    click("取消", sheet)
    assert before == board()
    click("7 天内不再提醒", page.locator(".rt-tip").first)
    expect(page.locator(".rt-tip")).to_have_count(1)
    click("查看建议", page.locator(".rt-tip"))
    expect(sheet.locator(".rt-diff")).to_contain_text("每 1 小时")
    confirm()
    assert board()[1]["jobs"][0]["schedule"] == "every 1h"

    click("账号", page.locator(".rail"))
    add("@测试号")
    click("运营方案", sheet)
    click("常规运营", sheet)
    bind()
    click("运营", page.locator(".acctpage .tabs"))
    expect(card).to_contain_text("每周日 23:00")
    assert len(board()[-1]["jobs"]) == 4
    # Same action, same column. The reading view never contains configuration controls.
    expect(card.locator("details, input, select")).to_have_count(0)
    def aligned(elements):
        xs = elements.evaluate_all("els=>els.map(el=>el.getBoundingClientRect().left)")
        assert len(xs) >= 2 and max(xs)-min(xs)<1, xs
    for column in range(1,4):
        aligned(card.locator(f".plan-grid > span:nth-child({column})"))
    saved = board()
    click("管理方案", card)
    click("详细设置", sheet)
    click("选择模板", sheet)
    click("常规运营", sheet)
    aligned(sheet.locator(".rt-config .rt-clock"))
    aligned(sheet.locator(".rt-config label input"))
    sheet.get_by_label("每次条数").first.fill("15")
    click("核对变化", sheet)
    expect(sheet.locator("select, input, details")).to_have_count(0)
    expect(sheet.locator(".rt-diff")).to_contain_text("当前安排")
    expect(sheet.locator(".rt-diff")).to_contain_text("调整后")
    click("取消", sheet)
    assert board() == saved
    click("管理方案", card)
    click("暂停托管", card)
    confirm()
    expect(card).to_contain_text("已暂停")
    click("管理方案", card)
    expect(card).to_contain_text("恢复托管")
    assert not board()[-1]["review"]["enabled"]
    click("恢复托管", card)
    confirm()
    expect(card).to_contain_text("已开启")
    click("管理方案", card)
    expect(card).to_contain_text("暂停托管")
    assert all(j["enabled"] for j in board()[-1]["jobs"])

    click("复制给其他账号", card)
    sheet.get_by_label("@小鹿的厨房").first.check()
    click("下一步", sheet)
    expect(sheet.locator(".rt-diff")).to_contain_text("周末早午餐")
    confirm()
    target = board()[0]["jobs"]
    assert next(j for j in target if j["skill"] == "xhs.reply_comments")["trust"] == "sample"
    assert next(j for j in target if j["skill"] == "xhs.warmup")["params"]["topics"] == ["周末早午餐"]

    click("管理方案", card)
    click("管理全部账号", card)
    click("批量管理", table)
    table.get_by_label("筛选平台").select_option("xhs")
    expect(table.locator("tbody tr")).to_have_count(4)
    table.get_by_label("选择 @树语").check()
    table.get_by_label("选择 @小鹿的厨房").check()
    click("批量调整", table)
    click("选择模板", sheet)
    click("仅做监测", sheet)
    click("保存为模板", sheet)
    sheet.get_by_label("模板名").fill("基础巡查")
    sheet.get_by_role("button", name="保存 @小鹿的厨房 的安排").click()
    click("核对变化", sheet)
    expect(sheet.locator(".rt-diff")).to_have_count(2)
    confirm()
    expect(table.locator("tbody").get_by_text("基础巡查", exact=True).first).to_be_visible()
    assert all(not j["enabled"] for r in board()[:2] for j in r["jobs"] if j["skill"].endswith("reply_comments"))

    table.get_by_label("@树语 账号巡检").click()
    sheet.get_by_label("每天执行时间").fill("10:15")
    click("核对变化", sheet)
    confirm()
    expect(table.get_by_label("@树语 账号巡检")).to_contain_text("10:15")
    click("对话", page.locator(".rail"))
    send("所有新号的浏览时间都减半。")
    expect(sheet.locator(".rt-diff")).to_contain_text("450 秒")
    confirm()
    assert next(j for j in board()[-1]["jobs"] if j["skill"].startswith("sma."))["params"]["run_seconds"] == 450
    send("以后新增的小红书账号都默认用这套方案。")
    click("保存方案", sheet)
    click("账号", page.locator(".rail"))
    add("@第二个测试号")
    expect(sheet.locator(".rt-onboard")).to_contain_text("450 秒")
    click("运营方案", sheet)
    click("暂不托管", sheet)
    bind()
    assert not board()[-1]["jobs"]
    assert not errors, errors
    print("Routine suggestions, onboarding, copy, pause, batch, template, cell, chat and default checks passed.")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        run(browser.new_page(viewport=dict(width=1280, height=800)), sys.argv[1])
        browser.close()
