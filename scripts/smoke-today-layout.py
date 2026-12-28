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

    def layout(columns=2):
        # Read the rendered rectangles, including margins inherited from shared card styles.
        result = desk.evaluate("""desk => {
          const rect = e => e.getBoundingClientRect();
          const visible = e => e.getClientRects().length > 0;
          const groups = [...desk.children].filter(visible);
          const rows = groups.map(g => [...g.children].filter(visible).map(rect));
          const gaps = rows.flatMap(list => list.slice(1).map((r,i) => r.top - list[i].bottom));
          return {groups:groups.length, gaps, tops:rows.map(list => list[0].top),
            widths:rows.map(list => list[0].width), width:desk.clientWidth,
            horizontal:[desk,...groups,...desk.querySelectorAll('.roster-row,.rt-tip,.ops-review')]
              .some(e => e.scrollWidth > e.clientWidth + 1)};
        }""")
        assert result["groups"] == columns, result
        assert not result["horizontal"], result
        assert all(abs(gap - 16) <= 1 for gap in result["gaps"]), result
        assert max(result["tops"]) - min(result["tops"]) <= 1, result
        assert abs(sum(result["widths"]) + (columns - 1) * 16 - result["width"]) <= 1, result

    expect(loc("#participate > .account-work").first).to_be_visible()
    expect(loc(".day-summary > :first-child")).to_have_id("review")
    pending = review.get_by_role("button", name="查看当前待确认")
    pending.press("Enter")
    expect(loc("#participate [data-row]").first).to_be_focused()
    layout()
    page.set_viewport_size(dict(width=1024, height=740))
    layout()
    page.set_viewport_size(dict(width=900, height=700))
    tabs.last.click()
    expect(loc("#progress")).to_be_visible()
    tabs.first.click()
    expect(loc("#participate")).to_be_visible()
    first = loc("#participate > .account-work").first
    expect(first).to_be_in_viewport()
    assert abs(first.bounding_box()["y"] - desk.bounding_box()["y"]) <= 1
    assert desk.evaluate("e => e.scrollHeight > e.clientHeight && e.scrollTop === 0")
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
        return {...r, accounts, asks:[], drafts:[], recent:r.recent.slice(0,1), ...window.sample};
      };
      window.__mockEmit("loop://changed", null);
    }""")
    expect(loc(".roster-row")).to_have_count(6)
    expect(loc(".rt-tip")).to_have_count(1)
    expect(loc("#participate > :first-child")).to_have_id("review")
    expect(loc(".daily").get_by_text("待办已清空", exact=True)).to_have_count(1)
    expect(loc(".today-brief h1")).to_contain_text("4 项执行失败")
    expect(review.locator(".review-breakdown b")).to_have_text(["5", "4", "0"])
    split = review.locator(".review-split")
    assert abs(split.evaluate("e => e.lastChild.offsetWidth/e.offsetWidth") - 4/9) < .01
    expect(review.locator(".review-breakdown button")).to_have_count(2)
    expect(loc(".roster-trend")).to_have_count(0)
    expect(loc(".roster-row").first.locator(".roster-value")).to_have_text("0")
    layout()
    loc(".theme-trigger").click()
    expect(loc(".loop.light")).to_be_visible()
    layout()
    review.locator("summary").click()
    expect(review.locator("p")).to_be_visible()
    layout()
    failures = review.get_by_role("button", name="查看过去 24 小时失败的 4 项")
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
    review.get_by_role("button", name="查看过去 24 小时完成的 5 项").press("Enter")
    expect(rows).to_have_count(5)
    expect(rows.locator(".down")).to_have_count(0)
    expect(loc("#progress")).to_contain_text("过去 24 小时 · 完成")
    loc(".return-line button").click()
    page.evaluate("window.readError = true; window.sample.done24h = 6; window.__mockEmit('loop://changed', null)")
    expect(review.locator(".review-results b").first).to_have_text("6")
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
    expect(review.locator(".review-breakdown b")).to_have_text(["0", "0", "0"])
    expect(split).to_have_count(0)
    expect(review.locator(".review-breakdown button")).to_have_count(0)
    trend = loc(".roster-row").filter(has_text="超长账号").locator(".follower-trend")
    expect(trend).to_have_attribute("data-direction", "down")
    assert trend.locator("path").get_attribute("d").count("M") == 3
    expect(loc(".roster-row").filter(has_text="测试账号 1").locator(".follower-trend")).to_have_attribute("data-direction", "flat")
    expect(loc(".roster-row").filter(has_text="测试账号 2").locator(".follower-trend")).to_have_count(0)
    search = roster.get_by_label("筛选账号")
    search.fill("@小鹿的厨房")
    loc(".roster-row").click()
    expect(loc(".acctpage")).to_be_visible()
    loc(".return-line button").click()
    expect(search).to_have_value("@小鹿的厨房")
    expect(loc(".roster-row")).to_have_count(1)
    search.fill("")
    page.evaluate("window.sample = {failed24h:undefined, done24h:5}; window.__mockEmit('loop://changed', null)")
    expect(review.locator(".review-breakdown b")).to_have_text(["5", "—", "0"])
    expect(split).to_have_count(0)
    review.locator("summary").click()
    review.locator("select").select_option("silent")
    expect(review).to_have_count(0)
    layout(columns=1)
    assert not errors, errors
    print("Today layout, review drill-down, retry, trends and return context passed.")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        run(browser.new_page(viewport=dict(width=1350, height=844)), sys.argv[1])
        browser.close()
