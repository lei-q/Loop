"""Run against a local Vite server with the mock host. Never submit a post."""
import sys
from playwright.sync_api import sync_playwright, expect


def run(page, url):
    page.set_default_timeout(5000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(url.rstrip("/") + "/?mock")
    page.locator(".rail").wait_for()
    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("Only runs in a mock host");
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      window.checkedPosts = [];
      host.invoke = async (cmd, args) => {
        if (cmd === "loop_publish_post") {
          if (!window.testCopies) throw Error("Unexpected submission");
          const accountId=args.post.accountIds[0];
          testCopies.push(accountId);
          if(testCopies.length===2) throw Error("模拟该账号未创建任务");
          return [{accountId,threadId:"test-thread",taskId:"test-task"}];
        }
        if (cmd === "loop_schedule_posts") throw Error("Unexpected schedule");
        if (cmd === "loop_check_post") window.checkedPosts.push(args.post);
        if (cmd === "plugin:dialog|open") return ["wide.png","tall.png","square.png"];
        if (cmd === "loop_local_media_preview") {
          const [w,h] = args.path==="wide.png"?[1600,900]:args.path==="tall.png"?[900,1600]:[1080,1080];
          const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="teal"/></svg>`;
          return "data:image/svg+xml,"+encodeURIComponent(svg);
        }
        return invoke(cmd,args);
      };
    }""")
    page.locator('.rail [title="全平台分发"]').click()
    ui = page.locator(".bc-space")

    def click(name):
        ui.get_by_role("button", name=name).first.click()

    title = "镰仓，等一列开往海边的电车"
    body = "在镰仓高校前站下车。\n\n" + "沿着海边走一会儿。" * 18
    ui.get_by_label("原稿标题").fill(title)
    ui.get_by_label("原稿正文").fill(body)
    expect(ui.locator(".bc-meta")).not_to_contain_text("视频")
    # The text-only preview must have room for the body even with a title.
    assert ui.locator(".bc-text .bc-caption").first.evaluate(
        "el => el.clientHeight > parseFloat(getComputedStyle(el).lineHeight) * 3")
    page.set_viewport_size({"width": 2560, "height": 2160})
    assert ui.locator(".bc-text .bc-caption").first.evaluate(
        "el => el.clientHeight >= parseFloat(getComputedStyle(el).lineHeight) * 11")
    click("列表视图")
    assert ui.locator(".bc-list .bc-card").first.bounding_box()["width"] <= 960
    assert ui.locator(".bc-summary span").first.evaluate(
        "el => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) * 2 + 1")
    click("网格视图")
    click("放大预览 小红书")
    expect(ui.locator(".bc-expanded-preview .bc-caption")).to_contain_text(body)
    click("关闭预览")
    page.set_viewport_size({"width": 1280, "height": 860})
    click("添加图片或视频")
    click("下一份素材")
    click("设为封面")
    click("放大素材")
    full = ui.locator(".bc-lightbox[open] img")
    for name in ["tall.png", "square.png", "wide.png"]:
        expect(full).to_have_attribute("alt", name)
        assert full.evaluate("e => getComputedStyle(e).objectFit==='contain'")
        ui.locator(".bc-lightbox[open] .bc-next").click()
    click("关闭素材")
    click("发布范围")
    scope = ui.locator(".bc-scope-dialog")
    expect(scope.locator("input:disabled")).to_have_count(1)
    click("全选可用账号")
    scope.get_by_role("button", name="取消", exact=True).click()
    expect(ui.locator(".bc-actions .primary")).to_be_disabled()
    click("发布范围")
    expect(scope.locator(":checked")).to_have_count(0)
    click("全选可用账号")
    click("应用发布范围")
    click("收起原稿")
    expect(ui.locator(".bc-original")).to_have_count(0)
    expect(ui.locator(".bc-grid .bc-card")).to_have_count(3)
    expect(ui.locator(".bc-rail")).to_have_count(1)
    expect(ui.locator(".bc-note")).to_have_count(2)
    click("海外")
    expect(ui.locator(".bc-card")).to_have_count(0)
    expect(ui.locator(".bc-actions .primary")).to_contain_text("3")
    click("全部")
    click("展开原稿")
    expect(ui.get_by_label("原稿正文")).to_have_value(body)
    for width in [1920, 1440, 1280, 1024, 840, 720]:
        page.set_viewport_size({"width": width, "height": 860})
        page.evaluate("() => new Promise(r => requestAnimationFrame(()=>requestAnimationFrame(r)))")
        assert ui.evaluate("""el => {
          const left = el.querySelector('.bc-original').getBoundingClientRect();
          const first = el.querySelector('.bc-card').getBoundingClientRect();
          return left.right < first.left && Math.abs(left.top-first.top)<1 &&
            el.scrollWidth<=el.clientWidth &&
            [...el.querySelectorAll('.bc-card,.bc-post,.bc-card-foot,.bc-card-head,textarea')]
              .every(e=>e.scrollWidth<=e.clientWidth+1 && e.scrollHeight<=e.clientHeight+1);
        }"""), width
    page.set_viewport_size({"width": 1280, "height": 860})
    ui.locator(".bc-card").first.get_by_role("button",name="微调",exact=True).click()
    ui.locator(".bc-edit-dialog .bc-form textarea").nth(1).fill("只修改第一个账号")
    click("保存微调")
    click("收起原稿")
    click("核对发布")
    expect(ui.locator(".bc-check-row")).to_have_count(3)
    posts = page.evaluate("checkedPosts")
    assert len({post["accountIds"][0] for post in posts}) == 3
    assert all(post["files"] == ["tall.png", "wide.png", "square.png"] for post in posts)
    assert sum("只修改第一个账号" in post["body"] for post in posts) == 1
    assert sum(body in post["body"] for post in posts) == 2
    submit = ui.get_by_role("button", name="确认发布到 3 个账号")
    expect(submit).to_be_disabled()
    for ack in ui.locator(".bc-review input").all():
        ack.check()
    expect(submit).to_be_enabled()
    ui.get_by_role("button", name="查看发布手机").first.click()
    expect(page.locator(".pip")).to_be_visible()
    expect(ui.locator("dialog[open]")).to_have_count(0)
    page.locator(".pip-close").first.click()
    expect(submit).to_be_visible()
    expect(submit).to_be_enabled()
    expect(ui.locator(".bc-review input:checked")).to_have_count(3)
    ui.locator(".bc-check-row .bc-target-row input").first.uncheck()
    expect(ui.get_by_role("button", name="确认发布到 2 个账号")).to_be_disabled()
    click("重新检查")
    expect(ui.locator(".bc-review input")).to_have_count(2)
    expect(ui.locator(".bc-review input:checked")).to_have_count(0)
    for ack in ui.locator(".bc-review input").all():
        ack.check()
    page.evaluate("window.testCopies=[]")
    click("确认发布到 2 个账号")
    expect(ui.locator("dialog[open]")).to_contain_text("模拟该账号未创建任务")
    expect(ui.locator(".bc-check-row .bc-target-row input:checked")).to_have_count(1)
    expect(ui.get_by_role("button", name="确认发布到 1 个账号")).to_be_disabled()
    click("重新检查")
    expect(ui.locator(".bc-receipt-check input")).to_have_count(1)
    ui.locator(".bc-review:not(.bc-receipt-check) input").check()
    expect(ui.get_by_role("button",name="确认发布到 1 个账号")).to_be_disabled()
    ui.locator(".bc-receipt-check input").check()
    expect(ui.get_by_role("button",name="确认发布到 1 个账号")).to_be_enabled()
    assert page.evaluate("testCopies.length===2 && testCopies[0]!==testCopies[1] && checkedPosts.at(-1).accountIds[0]===testCopies[1]")
    click("返回修改")
    click("发布记录")
    batch = ui.locator(".bc-batch").filter(has_text=title)
    expect(batch).to_contain_text("提交结果未知 1")
    expect(batch).to_contain_text("模拟该账号未创建任务")
    expect(batch.locator(".bc-log-row")).to_have_count(2)
    click("返回分发")
    click("发布范围")
    click("编辑人设")
    expect(page.locator(".account-persona-card")).to_be_visible()
    assert not errors, errors
    print("Broadcast smoke passed")


def check_account_time(page, url):
    page.set_default_timeout(7000)
    page.goto(url.rstrip("/") + "/?mock")
    page.locator(".rail").wait_for()
    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("Only runs in a mock host");
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      host.invoke = async (cmd, args) => {
        if (cmd === "loop_publish_post") throw Error("Unexpected submission");
        if (cmd === "loop_schedule_posts") window.batch = args.copies;
        return invoke(cmd,args);
      };
    }""")
    page.locator('.rail [title="账号"]').click()
    page.locator(".acctlist").get_by_text("@小鹿的厨房", exact=True).click()
    page.get_by_role("button", name="设置发布时区").click()
    page.get_by_label("搜索国家或地区").fill("美国")
    page.locator(".zone-list").get_by_role("button", name="美国", exact=True).click()
    save = page.locator(".sft").get_by_role("button", name="保存", exact=True)
    expect(save).to_be_disabled()
    page.locator(".zone-list").get_by_text("America/New_York", exact=True).click()
    save.click()
    expect(page.locator(".account-zone")).to_contain_text("America/New_York")
    page.locator('.rail [title="全平台分发"]').click()
    ui = page.locator(".bc-space")
    def click(name):
        ui.get_by_role("button", name=name).first.click()
    body = ui.get_by_label("原稿正文")
    body.fill("跨时区测试")
    click("新建帖子")
    expect(ui.get_by_role("dialog", name="新建帖子？")).to_be_visible()
    page.keyboard.press("Escape")
    expect(body).to_have_value("跨时区测试")
    click("新建帖子")
    click("清空并新建")
    expect(body).to_have_value("")
    body.fill("跨时区测试")
    click("发布范围")
    click("全选可用账号")
    click("应用发布范围")
    ui.get_by_label("发布时间", exact=True).select_option("timed")
    clock = ui.get_by_label("定时发布时间")
    clock.fill("2030-03-10T02:30")
    click("核对发布")
    expect(ui.locator(".bc-check-row .error")).to_contain_text("夏令时")
    click("返回修改")
    clock.fill("2030-07-01T09:00")
    click("核对发布")
    expect(ui.locator(".bc-plan")).to_have_count(3)
    for ack in ui.locator(".bc-review input").all():
        ack.check()
    click("确认定时发布")
    expect(ui.locator(".bc-log-row").filter(has_text="America/New_York")).to_have_count(1)
    times = page.evaluate("batch.map(c=>[c.publishZone,new Date(c.plannedAt).toISOString()])")
    assert times.count(["America/New_York", "2030-07-01T13:00:00.000Z"]) == 1, times
    assert times.count(["Asia/Shanghai", "2030-07-01T01:00:00.000Z"]) == 2, times
    click("取消排期")
    expect(ui.get_by_role("dialog", name="取消这条排期？")).to_be_visible()
    click("确认取消排期")
    expect(ui.locator(".bc-log").first.locator(".bc-log-row")).to_have_count(2)
    print("Account time and new-post dialog passed")

def check_platform_wall(page, url):
    """Exercise all eight prototype surfaces with long handles and real mock media."""
    page.set_default_timeout(8000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(url.rstrip("/") + "/?mock")
    page.locator(".rail").wait_for()
    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("Only runs in a mock host");
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      const platforms = ["instagram","tiktok","youtube","x","threads","xhs","douyin","bilibili"];
      host.invoke = async (cmd, args) => {
        if (cmd === "loop_publish_post") {
          if (!window.testCopies) throw Error("Unexpected submission");
          const accountId=args.post.accountIds[0];
          testCopies.push(accountId);
          if(testCopies.length===2) throw Error("模拟该账号未创建任务");
          return [{accountId,threadId:"test-thread",taskId:"test-task"}];
        }
        if (cmd === "loop_schedule_posts") throw Error("Unexpected schedule");
        const result = await invoke(cmd, args);
        if (cmd === "loop_today") {
          result.accounts = platforms.map((platform,i) => ({
            ...result.accounts[0], platform, id:"target"+i, phoneId:i<5?"C":"A",
            handle:i===0?"@lan.onfilm.collections_kamakura_2026":"@lan"+i,
            personaId:i<5?"p1":"p2", personaName:i<5?"旅行影像":"旅行指南"
          }));
        }
        return result;
      };
      window.__mockEmit("loop://changed",null);
    }""")
    page.locator('.rail [title="全平台分发"]').click()
    ui = page.locator(".bc-space")
    expect(ui.locator(".bc-card")).to_have_count(8)
    ui.get_by_label("原稿标题").fill("镰仓，等一列开往海边的电车")
    ui.get_by_label("原稿正文").fill("在镰仓高校前站下车。\n\n沿着海边走了一会儿。")
    ui.get_by_role("button", name="添加图片或视频").click()
    expect(ui.locator(".bc-original > .bc-gallery > .bc-stage img")).to_be_visible()
    ui.get_by_role("button", name="发布范围").click()
    ui.get_by_role("button", name="全选可用账号").click()
    ui.get_by_role("button", name="应用发布范围").click()
    ui.get_by_role("button", name="收起原稿").click()
    expect(ui.locator(".bc-grid .bc-visual img")).to_have_count(8)
    assert ui.locator(".bc-grid .bc-post").evaluate_all("""posts => posts.map(el =>
      [...el.classList].find(name=>name!=="bc-post"))""") == [
        "bc-feed", "bc-reel", "bc-video", "bc-timeline",
        "bc-timeline", "bc-note", "bc-reel", "bc-video",
    ]
    expect(ui.locator(".bc-rail")).to_have_count(2)
    expect(ui.locator(".bc-interactions")).to_have_count(3)
    for expanded in (False, True):
        if expanded:
            page.locator(".theme-trigger").click()
            ui.get_by_role("button", name="展开原稿").click()
        for width, height in [(1440,900), (3440, 1440), (1440,2160), (3840, 2160), (2560,720), (2560, 900), (1920, 2160),
                              (1680, 900), (1280, 1800), (1280, 900), (960, 900), (720, 900)]:
            page.set_viewport_size({"width": width, "height": height})
            page.evaluate("() => new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
            assert ui.evaluate("""el => {
              const cards = [...el.querySelectorAll('.bc-grid .bc-card')];
              const rect = (card,selector)=>card.querySelector(selector).getBoundingClientRect();
              const wall = el.querySelector('.bc-wall').clientWidth;
              const columns = Math.min(cards.length,wall<450?1:wall<690?2:wall<932?3:Math.max(4,Math.floor((wall+12)/264)));
              if (cards.filter(c=>c.offsetTop===cards[0].offsetTop).length!==columns) return false;
              if (el.scrollWidth>el.clientWidth) return false;
              return cards.every((card,i)=>{
                const post = rect(card,'.bc-post'), media=rect(card,'.bc-visual');
                const first = cards[i-i%columns];
                if (post.width>325 || post.height>374 || (wall>=1308 && media.height<100)) return false;
                const strip = rect(card,'.bc-post-strip');
                if ((innerHeight>=1050) !== (strip.height>0)) return false;
                if (strip.height && (strip.top<post.bottom-1 || strip.bottom>rect(card,'.bc-card-foot').top)) return false;
                if (Math.abs(post.top-rect(first,'.bc-post').top)>1 ||
                    Math.abs(rect(card,'.bc-card-foot').top-rect(first,'.bc-card-foot').top)>1 ||
                    media.height<40 || card.scrollWidth>card.clientWidth+1) return false;
                if (card.querySelector('.bc-rail')) {
                  const rail=rect(card,'.bc-rail'), copy=rect(card,'.bc-reel-copy');
                  return rail.left>=copy.right && rail.right<=post.right && rail.bottom<=post.bottom;
                }
                if (card.querySelector('.bc-interactions') && rect(card,'.bc-interactions').top<media.bottom-1) return false;
                if (card.querySelector('.bc-timeline')) return rect(card,'.bc-caption').bottom<=media.top+1;
                if (card.querySelector('.bc-note')) return rect(card,'.bc-note-title').top>=media.bottom-1;
                return true;
              });
            }"""), (expanded, width, height)
    page.set_viewport_size({"width": 3440, "height": 1440})
    first = ui.locator(".bc-grid .bc-card").first
    first.locator(".bc-post-strip button").nth(1).click()
    expect(first.locator(".bc-counter")).to_have_text("2 / 2")
    expect(first.locator(".bc-post-strip button").nth(1)).to_have_attribute("aria-pressed","true")
    expect(ui.locator(".bc-counter").nth(1)).to_have_text("1 / 2")
    expect(ui.locator(".bc-expanded-preview")).to_be_hidden()
    first.locator(".bc-visual img").click()
    expect(ui.locator(".bc-expanded-preview .bc-counter")).to_have_text("2 / 2")
    ui.locator(".bc-expanded-preview .bc-prev").click()
    ui.get_by_role("button", name="关闭预览").click()
    expect(first.locator(".bc-counter")).to_have_text("1 / 2")
    expect(ui.locator(".bc-post-description").first).to_be_visible()
    assert first.locator(".bc-caption").evaluate(
        "el => el.clientHeight > parseFloat(getComputedStyle(el).lineHeight) * 2")
    ui.get_by_role("button", name="国内").click()
    expect(ui.locator(".bc-card")).to_have_count(3)
    assert ui.locator(".bc-card").first.bounding_box()["width"] <= 345
    ui.get_by_role("button", name="全部").click()
    page.set_viewport_size({"width": 1280, "height": 860})
    ui.get_by_role("button", name="海外").click()
    expect(ui.locator(".bc-card")).to_have_count(5)
    ui.get_by_role("button", name="国内").click()
    expect(ui.locator(".bc-card")).to_have_count(3)
    expect(ui.locator(".bc-actions .primary")).to_contain_text("8")
    expect(ui.locator(".bc-filter-hint")).to_contain_text("仅预览 3 个 · 本次发布 8 个")
    expect(ui.locator(".bc-issue").first).to_contain_text("当前为图片")
    only = ui.get_by_role("button",name="仅发布到这 3 个账号")
    only.click()
    scope = ui.locator(".bc-scope-dialog")
    expect(scope.locator(":checked")).to_have_count(3)
    scope.get_by_role("button",name="取消",exact=True).click()
    expect(ui.locator(".bc-actions .primary")).to_contain_text("8")
    only.click()
    scope.get_by_role("button",name="应用发布范围").click()
    expect(ui.locator(".bc-actions .primary")).to_contain_text("3")
    expect(ui.locator(".bc-card")).to_have_count(3)
    assert not errors, errors
    print("Eight-platform layout and explicit filtered targeting passed")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        base = sys.argv[1] if len(sys.argv)>1 else "http://localhost:5173"
        check_account_time(browser.new_page(timezone_id="Pacific/Honolulu"), base)
        run(browser.new_page(), base)
        check_platform_wall(browser.new_page(), base)
        browser.close()
