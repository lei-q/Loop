"""Check Today against the local Vite mock. Pass the dev server URL."""
import sys

from playwright.sync_api import expect, sync_playwright


def run(page, url):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_default_timeout(6000)
    page.goto(url.rstrip("/") + "/?mock&sma=ready")
    loc = page.locator
    expect(loc(".rt-tip")).to_have_count(2)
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
      host.invoke = async (cmd, args) => {
        const r = await invoke(cmd, args);
        if (cmd === "loop_routines") return {...r, activity:[]};
        if (cmd !== "loop_today") return r;
        const accounts = Array.from({length:6}, (_,i) => ({
          ...r.accounts[i % r.accounts.length], id:"layout-" + i,
          handle:i ? "测试账号 " + i : "超长账号名称".repeat(12), needsYou:0,
          status:i ? "new" : "ok", statusNote:"", replyTrust:null,
          followers:i ? null : 0, delta:null, trend:[null, null]
        }));
        return {...r, accounts, asks:[], drafts:[], done24h:5, failed24h:4};
      };
      window.__mockEmit("loop://changed", null);
    }""")
    expect(loc(".roster-row")).to_have_count(6)
    expect(loc(".rt-tip")).to_have_count(1)
    expect(loc("#participate > :first-child")).to_have_id("review")
    expect(loc(".daily").get_by_text("待办已清空", exact=True)).to_have_count(1)
    expect(review.locator(".review-breakdown b")).to_have_text(["5", "4", "0"])
    expect(loc(".roster-trend")).to_have_count(0)
    expect(loc(".roster-row").first.locator(".roster-value")).to_have_text("0")
    layout()
    loc(".theme-trigger").click()
    expect(loc(".loop.light")).to_be_visible()
    layout()
    review.locator("summary").click()
    expect(review.locator("p")).to_be_visible()
    layout()
    review.get_by_text("查看异常与执行记录").click()
    expect(loc("#progress")).to_be_visible()
    layout()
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
    review.locator("summary").click()
    review.locator("select").select_option("silent")
    expect(review).to_have_count(0)
    layout(columns=1)
    assert not errors, errors
    print("Today alignment, spacing, empty inbox, navigation and responsive layout passed.")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        run(browser.new_page(viewport=dict(width=1350, height=844)), sys.argv[1])
        browser.close()
