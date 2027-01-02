"""Check Today against the local Vite mock. Pass the dev server URL."""
import sys

from playwright.sync_api import expect, sync_playwright


def run(page, url):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_default_timeout(6000)
    page.goto(url.rstrip("/") + "/?mock&sma=ready")
    loc = page.locator
    # The default board no longer adds a second tip for retired comment automation.
    expect(loc(".rt-tip")).to_have_count(1)
    expect(loc(".rt-tip")).to_contain_text("账号还没有日常安排")
    assert page.evaluate("!!window.__mockEmit"), "mock host required"
    desk = loc(".daily .desk")
    tabs = loc(".brief-sub .seg button")
    roster = loc("#performance")
    review = loc("#review")
    metrics = loc(".today-conclusion-metrics")
    numbers = metrics.locator("strong")

    def layout(columns=2):
        # Read the rendered rectangles, including margins inherited from shared card styles.
        result = desk.evaluate("""desk => {
          const rect = e => e.getBoundingClientRect();
          const visible = e => e.getClientRects().length > 0;
          const band = desk.querySelector('.today-conclusion-band');
          const groups = [...desk.querySelectorAll(':scope > .day-column')].filter(visible);
          const rows = groups.map(g => [...g.children].filter(visible).map(rect));
          const gaps = rows.flatMap(list => list.slice(1).map((r,i) => r.top - list[i].bottom));
          gaps.push(rect(desk).top - rect(desk.previousElementSibling).bottom);
          if (band) gaps.push(rect(groups[0]).top - rect(band).bottom);
          const stacked = groups.length > 1 && rect(groups[0]).left === rect(groups[1]).left;
          if (stacked) gaps.push(rect(groups[1]).top - rect(groups[0]).bottom);
          return {groups:groups.length, gaps, tops:rows.map((list,i) => list[0].top + groups[i].scrollTop),
            stacked, widths:rows.map(list => list[0].width), width:desk.clientWidth,
            horizontal:[desk,...groups,...desk.querySelectorAll('.roster-row,.rt-tip,.ops-review,.today-conclusion-band,.loop-flow-bar,.loop-flow ol')]
              .some(e => e.scrollWidth > e.clientWidth + 1)};
        }""")
        assert result["groups"] == columns, result
        assert not result["horizontal"], result
        assert all(abs(gap - 16) <= 1 for gap in result["gaps"]), result
        assert result["stacked"] == (columns > 1 and result["width"] <= 860), result
        if result["stacked"]:
            assert all(abs(w - result["width"]) <= 1 for w in result["widths"]), result
        else:
            assert max(result["tops"]) - min(result["tops"]) <= 1, result
            assert abs(sum(result["widths"]) + (columns - 1) * 16 - result["width"]) <= 1, result

        # Measure the actual glyph boxes. A centered inner grid can have a full-width button.
        offsets = roster.evaluate("""el => {
          const rect = node => node.getBoundingClientRect();
          const x = node => {
            const range = document.createRange();
            range.selectNodeContents(node);
            return range.getBoundingClientRect().left;
          };
          const name = x(el.querySelector('.roster-labels span'));
          const device = el.querySelector('.roster-device');
          const source = device.getClientRects().length ? x(device) : name;
          const value = el.querySelector('.roster-labels .roster-value');
          const center = node => rect(node).left + rect(node).width / 2;
          const status = el.querySelector('.roster-labels span:last-child');
          return [...el.querySelectorAll('.roster-row')].map(row => {
            const number = row.querySelector('.roster-value');
            return [x(row.querySelector('b')) - name, x(row.querySelector('.roster-who small')) - source,
              center(row.lastElementChild) - center(status),
              rect(status).top - rect(el.querySelector('.roster-labels span')).top,
              value ? rect(value).right - rect(number).right : 0];
          });
        }""")
        assert offsets and all(abs(d) <= 1 for row in offsets for d in row), offsets

    expect(loc("#participate > .account-work").first).to_be_visible()
    expect(loc(".day-summary > :first-child")).to_have_id("review")
    # The flow must share the overview row without pushing the two columns off screen.
    for selector in (".today-conclusion-band", "#participate > .account-work", "#review", ".roster-row"):
        expect(loc(selector).first).to_be_in_viewport(ratio=1)
    goals = loc(".loop-flow-bar button[aria-expanded]")
    goals.click()
    loc("#flow-work-w2").click()
    draft = loc(".ops-space #cycle-w2")
    expect(draft.locator("input").first).to_have_value("周末野餐的三明治")
    expect(draft.locator("textarea")).to_be_editable()
    loc(".return-line button").click()
    expect(goals).to_have_attribute("aria-expanded", "true")
    expect(loc("#flow-work-w2")).to_be_focused()
    loc("#flow-account-a4").get_by_text("查看账号表现").click()
    expect(loc("#compare-a4")).to_be_focused()
    loc(".return-line button").click()
    goals.click()
    verify = loc(".loop-flow li").filter(has_text="核实").locator("button")
    verify.click()
    expect(loc(".bc-space #cycle-w3")).to_be_focused()
    loc(".return-line button").click()
    expect(verify).to_be_focused()
    pending = metrics.get_by_role("button", name="待处理")
    pending.press("Enter")
    expect(loc("#participate [data-row]").first).to_be_focused()
    layout()
    for width in (1920, 1440, 1024):
        page.set_viewport_size(dict(width=width, height=800))
        layout()
    for width in (1280, 620):
        page.set_viewport_size(dict(width=width, height=600))
        layout()
        loc(".roster-row").last.evaluate("e => e.scrollIntoView({block:'center'})")
        expect(loc(".roster-row").last).to_be_in_viewport(ratio=1)
        expect(metrics).not_to_be_in_viewport()
        desk.evaluate("e => e.scrollTop = 0")
        expect(metrics).to_be_in_viewport(ratio=1)
    page.set_viewport_size(dict(width=900, height=700))
    layout()
    tabs.last.click()
    expect(loc("#progress")).to_be_visible()
    tabs.first.click()
    expect(loc("#participate")).to_be_visible()
    first = loc("#participate > .account-work").first
    expect(first).to_be_in_viewport()
    assert abs(first.bounding_box()["y"] - desk.bounding_box()["y"]) <= 1
    assert desk.evaluate("e => e.scrollHeight > e.clientHeight && e.scrollTop > 0")
    assert loc("#participate").evaluate("e => e.scrollHeight <= e.clientHeight + 1")

    # Reproduce a clear inbox with six accounts, four failures and one recommendation.
    page.set_viewport_size(dict(width=1350, height=844))
    page.evaluate("""() => {
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      window.sample = {done24h:5, failed24h:4};
      host.invoke = async (cmd, args) => {
        const r = await invoke(cmd, args);
        if (cmd === "loop_routines") return {...r, activity:[]};
        if (cmd === "loop_phone_runs") {
          if (window.readError) throw new Error("records unavailable");
          const fail = r.find(x => x.status === "failed");
          const now = Date.now();
          return [
            ...r.filter(x => x.status === "done").map(x => ({...x, endedAt:now})),
            ...Array.from({length:4}, (_,i) => ({...fail, id:"failed-" + i, endedAt:now-i})),
            {...fail, id:"expired", endedAt:now-90000000},
            {...fail, id:"unfinished", startedAt:now, endedAt:null},
            {...fail, id:"stopped", status:"stopped", endedAt:now}
          ];
        }
        if (cmd !== "loop_today") return r;
        const accounts = Array.from({length:6}, (_,i) => ({
          ...r.accounts[i % r.accounts.length], id:i === 5 ? "a3" : "layout-" + i,
          handle:i ? "测试账号 " + i : "超长账号名称".repeat(12), needsYou:0,
          status:i ? "new" : "ok", statusNote:"", replyTrust:null,
          followers:i ? null : 0, delta:null, trend:[null, null]
        }));
        if (window.showTrends) {
          accounts[0].trend = [10,null,11,12,null,0,0];
          accounts[1].trend = [null,null,null,null,null,0,0];
          accounts[2].trend = [null,null,null,null,null,null,2];
          accounts.push(r.accounts.find(a => a.handle === "@小鹿的厨房"));
        }
        const recent = [{...r.recent[0], endedAt:Date.now()-7200000}];
        return {...r, accounts, asks:[], drafts:[], recent, ...window.sample};
      };
      window.__mockEmit("loop://changed", null);
    }""")
    expect(loc(".roster-row")).to_have_count(6)
    expect(loc(".rt-tip")).to_have_count(1)
    expect(loc("#participate > :first-child")).to_have_id("review")
    expect(loc(".daily").get_by_text("待办已清空", exact=True)).to_have_count(1)
    expect(loc(".today-brief h1")).to_contain_text("4 项执行失败")
    expect(numbers).to_have_text(["5", "4", "0", "56%"])
    expect(metrics.locator(".conclusion-rate")).to_contain_text("9 次执行")
    expect(loc(".roster-trend")).to_have_count(0)
    expect(loc(".roster-row").first.locator(".roster-value")).to_have_text("0")
    expect(loc(".execution-marker")).to_have_count(1)
    assert loc(".execution-track").evaluate("""e => e.querySelector('.execution-now').getBoundingClientRect().bottom
        < e.querySelector('.execution-scale').getBoundingClientRect().top""")
    layout()
    loc(".theme-trigger").click()
    expect(loc(".loop.light")).to_be_visible()
    layout()
    review.locator("summary").click()
    expect(review.locator(".review-full")).to_be_visible()
    layout()
    failures = metrics.get_by_role("button", name="失败")
    failures.click()
    expect(loc("#progress")).to_be_visible()
    expect(loc("#progress")).to_contain_text("过去 24 小时 · 失败")
    rows = loc("#progress .run-record")
    expect(rows).to_have_count(4)
    assert rows.evaluate_all("els => els.map(e => e.dataset.row)") == ["failed-" + str(i) for i in range(4)]
    recover = rows.first.get_by_text("恢复与管理")
    recover.click()
    expect(rows.first.locator(".journey-block")).to_be_visible()
    recover.click()
    layout()
    account_filter = loc("#progress").get_by_label("筛选工作账号")
    account_filter.select_option("layout-1")
    expect(rows).to_have_count(0)
    expect(loc("#progress")).to_contain_text("当前范围没有匹配的执行记录")
    account_filter.select_option("a3")
    rows.first.get_by_role("link").click()
    expect(loc(".acctpage")).to_be_visible()
    loc(".return-line button").click()
    expect(account_filter).to_have_value("a3")
    expect(rows).to_have_count(4)
    loc(".return-line button").click()
    expect(failures).to_be_focused()
    metrics.get_by_role("button", name="已完成").press("Enter")
    expect(rows).to_have_count(5)
    expect(rows.locator(".down")).to_have_count(0)
    expect(loc("#progress")).to_contain_text("过去 24 小时 · 完成")
    loc(".return-line button").click()
    page.evaluate("window.readError = true; window.sample.done24h = 6; window.__mockEmit('loop://changed', null)")
    expect(numbers.first).to_have_text("6")
    failures.click()
    expect(loc("#progress [role=alert]")).to_be_visible()
    expect(rows).to_have_count(0)
    page.evaluate("window.readError = false")
    loc("#progress").get_by_text("重试", exact=True).click()
    expect(rows).to_have_count(4)
    page.evaluate("window.sample.failed24h = 5; window.__mockEmit('loop://changed', null)")
    expect(loc("#progress")).to_contain_text("回顾显示 5 项，当前查到 4 项")
    page.evaluate("window.sample.failed24h = 4")
    loc("#progress").get_by_text("刷新回顾").click()
    expect(loc("#progress")).not_to_contain_text("回顾显示")
    loc("#progress").get_by_text("取消筛选").click()
    expect(loc("#progress .seg")).to_be_visible()
    tabs.first.click()
    expect(loc(".rt-tip")).to_have_count(1)
    layout()
    page.set_viewport_size(dict(width=900, height=700))
    assert abs(roster.bounding_box()["y"] - loc("#participate").bounding_box()["y"]
               - loc("#participate").bounding_box()["height"] - 16) <= 1
    page.set_viewport_size(dict(width=1350, height=844))
    loc(".rt-tip").get_by_text("7 天内不再提醒").click()
    expect(loc(".rt-tip")).to_have_count(0)
    layout()
    page.evaluate("""() => {
      window.sample = {failed24h:0, done24h:0};
      window.showTrends = true;
      window.__mockEmit("loop://changed", null);
    }""")
    expect(numbers).to_have_text(["0", "0", "0", "—"])
    expect(metrics.locator(".conclusion-rate")).to_contain_text("暂无可比记录")
    trend = loc(".roster-row").filter(has_text="超长账号").locator(".follower-trend")
    expect(trend).to_have_attribute("data-direction", "down")
    assert trend.locator("path").get_attribute("d").count("M") == 3
    expect(loc(".roster-row").filter(has_text="测试账号 1").locator(".follower-trend")).to_have_attribute("data-direction", "flat")
    expect(loc(".roster-row").filter(has_text="测试账号 2").locator(".follower-trend")).to_have_count(0)
    search = roster.get_by_label("筛选账号")
    search.fill("测试账号 1")
    expect(roster.locator(".roster-value")).to_have_count(0)
    for width in (1720, 1040):
        page.set_viewport_size(dict(width=width, height=800))
        layout()
    page.set_viewport_size(dict(width=1350, height=844))
    search.fill("不存在的账号")
    expect(loc(".roster-row")).to_have_count(0)
    roster.get_by_text("清除筛选").click()
    expect(loc(".roster-row")).to_have_count(7)
    summary = loc(".day-summary")
    summary.evaluate("e => e.scrollTop = e.scrollHeight")
    assert summary.evaluate("e => e.scrollTop > 0")
    expect(loc(".roster-row").last).to_be_in_viewport(ratio=1)
    expect(metrics).to_be_in_viewport(ratio=1)
    layout()
    summary.evaluate("e => e.scrollTop = 0")
    search.fill("@小鹿的厨房")
    loc(".roster-row").click()
    expect(loc(".acctpage")).to_be_visible()
    loc(".return-line button").click()
    expect(search).to_have_value("@小鹿的厨房")
    expect(loc(".roster-row")).to_have_count(1)
    search.fill("")
    page.evaluate("window.sample = {failed24h:undefined, done24h:5}; window.__mockEmit('loop://changed', null)")
    expect(numbers).to_have_text(["5", "—", "0", "—"])
    review.locator("summary").click()
    review.locator("select").select_option("silent")
    expect(review).to_have_count(0)
    layout(columns=1)
    assert not errors, errors
    print("Today spacing, roster alignment, scrolling, review drill-down, retry, trends and return context passed.")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        run(browser.new_page(viewport=dict(width=1350, height=844)), sys.argv[1])
        browser.close()
