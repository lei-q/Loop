"""Exercise the operations dashboard in the built-in mock desktop."""
import sys
from playwright.sync_api import expect, sync_playwright


def run(page, url):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(url.rstrip("/") + "/?mock&sma=ready")
    page.set_default_timeout(5000)
    rail = page.locator(".rail")
    rail.wait_for()
    assert page.evaluate("!!window.__mockEmit"), "mock host required"

    def click(text, scope=page):
        scope.get_by_text(text, exact=True).click()

    def plans():
        return page.evaluate("window.__TAURI_INTERNALS__.invoke('loop_today').then(t=>t.cycle.plans)")

    click("账号", rail)
    goal = page.locator(".account-goal")
    goal.get_by_role("button").click()
    goal.get_by_label("运营目标", exact=True).fill("提升粉丝数")
    click("保存目标", goal)
    expect(goal).to_contain_text("提升粉丝数")
    click("运营", rail)
    ops = page.locator(".ops-space")
    expect(ops.locator(".ops-nav button")).to_have_count(3)
    expect(ops.locator(".ops-graph button")).to_have_count(7)
    expect(ops.locator(".ops-roster .ops-spark")).to_have_count(4)
    expect(ops.locator(".ops-side .ops-web")).to_be_visible()
    expect(ops.locator(".ops-roster .ops-spark").last).to_be_in_viewport()
    assert abs(ops.locator(".ops-performance").bounding_box()["y"]
               - ops.locator(".ops-side").bounding_box()["y"]) <= 1
    ops.locator(".ops-graph button").last.focus()
    expect(ops.locator(".ops-graph button b")).to_have_text("96,541")
    for width in [1440, 1024, 820, 640]:
        page.set_viewport_size(dict(width=width, height=800))
        assert ops.locator(".ops-body").evaluate("el => el.scrollWidth <= el.clientWidth"), width
    page.set_viewport_size(dict(width=1024, height=768))
    click("数据监测", ops)
    row = ops.locator(".ops-monitor-card").filter(has_text="@小鹿的厨房")
    click("开启数据监测", row)
    expect(row.locator("select:visible")).to_have_count(0)
    assert plans() == []
    click("取消", row)
    assert plans() == []
    click("开启数据监测", row)
    click("确认并开启采集", row)
    expect(row).to_contain_text("每天采集")
    plan, = plans()
    assert plan["collect"] and plan["focus"] == "followers" and plan["hours"] == 24
    click("调整监测", row)
    row.locator("summary").click()
    row.get_by_label("频率").select_option("168")
    row.get_by_label("观察指标").select_option("saves")
    row.get_by_role("checkbox").uncheck()
    click("仅复盘已有数据", row)
    expect(row).to_contain_text("每周复盘已有数据")
    plan, = plans()
    assert not plan["collect"] and plan["hours"] == 168 and plan["focus"] == "saves"
    assert plan["goal"] == "提升粉丝数"
    click("返回总览", ops)
    click("运营方案", ops)
    table = ops.locator(".rt-table")
    expect(table.get_by_text("批量调整")).to_have_count(0)
    expect(table.get_by_text("新建模板")).not_to_be_visible()
    expect(table.locator(".rt-overview").first).to_be_visible()
    click("批量管理", table)
    before = table.locator("thead th").count()
    click("显示全部流程", table)
    assert table.locator("thead th").count() > before
    click("只看已有安排", table)
    expect(table.locator("thead th")).to_have_count(before)
    click("返回总览", ops)
    click("互动动态", ops)
    expect(ops.locator(".lvc")).to_contain_text("待确认")
    click("返回总览", ops)
    click("同篇跨平台对比", ops)
    chart = ops.locator(".ops-content")
    selector = chart.get_by_label("选择分发原稿")
    rows = chart.locator(".ops-content-row")
    expect(selector).to_have_value("brunch")
    expect(rows).to_have_count(2)
    expect(rows.first).to_contain_text("小红书")
    expect(rows.first.locator("strong")).to_have_text("2,406")
    expect(rows.last.locator("strong")).to_have_text("1,724")
    tracks = chart.locator(".ops-content-track")
    widths = tracks.evaluate_all("els => els.map(el => [...el.children].reduce((sum,i) => sum + i.getBoundingClientRect().width, 0))")
    assert abs(widths[1] / widths[0] - 1724 / 2406) < 0.002
    click("点赞", chart)
    expect(rows.first).to_contain_text("抖音")
    expect(rows.first.locator("strong")).to_have_text("1,350")
    rows.first.locator("summary").click()
    expect(rows.first.locator(".ops-copy")).to_contain_text("十分钟做一桌早午餐")
    click("总互动", chart)
    selector.select_option("sauce")
    expect(rows.first.locator("strong")).to_have_text("1,190")
    page.set_viewport_size(dict(width=640, height=800))
    assert chart.evaluate("el => el.scrollWidth <= el.clientWidth")
    # A repeated title isn't evidence of a shared original. A missing reading isn't zero.
    page.evaluate("""() => {
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      host.invoke = async (cmd, args) => {
        const result = await invoke(cmd, args);
        if (cmd !== "loop_cycle_history") return result;
        return result.map(w => {
          if(w.distribution?.id === "brunch") return {...w, title:"同名", distribution:undefined};
          if(w.distribution?.id !== "sauce") return w;
          const other = w.platform !== "xhs";
          return {...w, distribution:undefined, parent:other ? "sauce-a2" : "",
            metrics:other ? [] : [{at:1, likes:0, saves:0, comments:0}]};
        });
      };
    }""")
    click("全部账号", ops.locator(".ops-lens-tabs"))
    click("按内容", ops.locator(".ops-lens-tabs"))
    expect(selector.locator("option")).to_have_count(1)
    expect(rows.first.locator("strong")).to_have_text("0")
    expect(rows.last).to_contain_text("暂无作品数据")
    expect(rows.last.locator("strong")).to_have_count(0)
    page.set_viewport_size(dict(width=1280, height=800))
    page.evaluate("""() => {
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      window.checkedCopies = [];
      host.invoke = async (cmd, args) => {
        if (cmd === "loop_check_post") checkedCopies.push(args.post);
        return invoke(cmd, args);
      };
    }""")
    click("分发", rail)
    bc = page.locator(".bc-space")
    bc.get_by_label("原稿标题", exact=True).fill("测试同一原稿")
    bc.get_by_label("原稿正文", exact=True).fill("跨平台对比测试")
    bc.locator(".bc-personas").click()
    scope = bc.locator(".bc-scope-dialog")
    for name in ["@小鹿的厨房", "@小鹿厨房日常"]:
        scope.locator(".bc-target-row").filter(has_text=name).locator("input").check()
    click("应用发布范围 · 2", scope)
    account = bc.locator("article").filter(has_text="@小鹿厨房日常")
    click("微调", account)
    bc.locator(".bc-edit-dialog .bc-form textarea").first.fill("抖音专属标题")
    click("保存微调", bc)

    def preflight():
        click("核对发布 · 2", bc)
        expect(bc.locator(".bc-check-row")).to_have_count(2)
        copies = page.evaluate("window.checkedCopies.splice(0)")
        click("返回修改", bc)
        assert len(copies) == 2
        assert copies[0]["distribution"] == copies[1]["distribution"]
        return copies

    copies = preflight()
    assert {c["title"] for c in copies} == {"测试同一原稿", "抖音专属标题"}
    original = copies[0]["distribution"]
    assert original["title"] == "测试同一原稿" and original["id"]
    assert preflight()[0]["distribution"] == original
    bc.get_by_label("原稿正文", exact=True).fill("新一版原稿")
    click("核对版本 · 1", bc)
    expect(bc.locator(".bc-diff")).to_contain_text("新一版原稿")
    click("保留独立版本",bc)
    assert preflight()[0]["distribution"]["id"] != original["id"]
    assert not errors, errors
    print("Operations charts, layout, consent, settings and navigation passed.")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        run(browser.new_page(viewport=dict(width=1280, height=800)), sys.argv[1])
        browser.close()
