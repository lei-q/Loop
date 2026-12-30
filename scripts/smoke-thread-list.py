"""Exercise session filing, navigation, task badges and reading width on the local mock."""
import sys
from pathlib import Path
from playwright.sync_api import expect, sync_playwright


def run(page, base):
    page.set_default_timeout(6000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(base.rstrip("/") + "/?mock&sma=ready")
    loc = page.locator
    button = lambda name: page.get_by_role("button", name=name, exact=True)
    view = lambda name: loc(".cl .thread-switch").get_by_text(name, exact=True).click()
    topic = lambda title: loc(".cl .th").filter(has_text=title)
    titles = loc(".cl .tt")
    out = Path("output/thread-list")
    out.mkdir(exist_ok=True, parents=True)
    loc('.rail [title="对话"]').wait_for()
    page.evaluate("""() => {
        const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
        window.failRead = true;
        host.invoke = async (cmd, args) => {
          if (cmd === 'loop_threads' && window.failRead) {
            await new Promise(resolve => window.releaseRead = resolve);
            throw Error('读取失败');
          }
          if (cmd === 'loop_thread_flag' && window.failWrite) throw Error('未能保存');
          return invoke(cmd,args);
        };
    }""")
    loc('.rail [title="对话"]').click()
    expect(loc(".cl [role=status]")).to_contain_text("正在读取话题")
    page.evaluate("window.releaseRead()")
    expect(loc(".cl [role=alert]")).to_contain_text("列表更新失败")
    page.evaluate("window.failRead=false")
    loc(".cl").get_by_text("重试").click()
    expect(titles).to_have_text(["回评论节奏", "下周发布计划", "搜周末去哪儿"])
    expect(topic("下周发布计划")).to_contain_text("执行中")
    expect(topic("搜周末去哪儿")).to_contain_text("待确认")
    view("已归档")
    expect(loc(".thread-empty")).to_contain_text("暂无已归档话题")
    view("项目")
    page.get_by_label("搜索话题").fill("账号增长")
    expect(loc(".project-row").first).to_be_disabled()
    page.get_by_label("搜索话题").fill("")
    more = loc(".thread-more").first
    more.hover()
    more.focus()
    more.press("Enter")
    expect(loc(".thread-menu:popover-open")).to_be_visible()
    page.keyboard.press("Escape")
    expect(loc(".thread-menu:popover-open")).to_have_count(0)
    loc(".project-row").first.click()
    expect(titles).to_have_count(1)
    view("时间")
    expect(loc(".topic-folder")).to_have_count(0)
    expect(titles).to_have_text(["搜周末去哪儿", "回评论节奏", "下周发布计划"])
    topic("下周发布计划").locator(".bx").click()
    draft = loc("[data-loop-composer]")
    draft.fill("保留这段草稿")
    view("项目")
    expect(titles).to_have_count(1)
    loc(".project-row").first.click()
    expect(draft).to_have_value("保留这段草稿")

    def demo_states():
        page.evaluate("""() => {
          const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
          host.invoke = async (cmd, args) => {
            const rows = await invoke(cmd,args);
            if (cmd !== 'loop_threads') return rows;
            rows[0].taskStatus='failed';
            rows[2].taskStatus='done';
            rows[2].title='搜周末去哪儿 · '+'很长的标题'.repeat(20);
            return rows;
          };
          window.__mockEmit('loop://computer-task',{id:'demo', threadId:'t1', status:'failed'});
        }""")

    def action(label):
        topic("下周发布计划").locator(".thread-more").click()
        loc(".thread-menu:popover-open").get_by_text(label, exact=True).click()

    action("置顶")
    expect(titles.first).to_have_text("下周发布计划")
    action("删除话题")
    loc(".sheet2").get_by_text("取消", exact=True).click()
    expect(titles).to_have_count(3)
    page.evaluate("window.failWrite=true")
    action("归档")
    expect(page.get_by_text("未能保存", exact=False).first).to_be_visible()
    expect(titles).to_have_count(3)
    page.evaluate("window.failWrite=false")
    action("归档")
    expect(titles).to_have_count(2)
    expect(draft).to_have_value("保留这段草稿")
    view("已归档")
    expect(titles).to_have_text(["下周发布计划"])
    page.get_by_label("搜索话题").fill("不存在")
    expect(loc(".thread-empty")).to_contain_text("没有匹配")
    button("清除搜索").click()
    action("取消归档")
    expect(titles.first).to_have_text("下周发布计划")
    expect(loc(".project-inline")).to_have_value("p1")
    expect(draft).to_have_value("保留这段草稿")
    view("时间")
    expect(titles.first).to_have_text("下周发布计划")
    width = lambda selector: loc(selector).first.bounding_box()["width"]
    normal = width(".comp")
    button("宽屏").click()
    assert width(".comp") > normal + 100
    assert width(".msg.a") > normal
    assert abs(width(".computer-result") - width(".comp")) < 2
    assert abs(width(".chat-activity") - width(".comp")) < 2

    def collapsed():
        expect(loc(".cl")).to_be_hidden()
        expect(loc(".cc-h .thread-sidebar-toggle")).to_have_attribute("aria-expanded", "false")
        assert loc(".cv").evaluate("""e => {
          const outer = e.getBoundingClientRect(), cc = e.querySelector('.cc').getBoundingClientRect();
          return cc.x === outer.x && cc.y === outer.y && cc.height === outer.height;
        }"""), "A collapsed topic list must not reserve a row or column"

    before = width(".cc")
    button("收起话题侧栏").click()
    collapsed()
    assert width(".cc") > before
    expect(button("展开话题侧栏")).to_be_focused()
    expect(loc(".cl .loop-mark")).to_have_count(0)
    expect(loc(".cl-list")).not_to_be_visible()
    button("打开话题工作区").click()
    collapsed()
    expect(loc(".workspace-panel")).to_be_visible()
    button("收起话题工作区").click()
    assert width(".cc") == width(".cv")
    expect(draft).to_have_value("保留这段草稿")
    page.reload()
    loc('.rail [title="对话"]').click()
    collapsed()
    button("展开话题侧栏").click()
    expect(button("宽屏")).to_have_attribute("aria-pressed", "true")
    expect(loc(".thread-flat .tt").first).to_have_text("下周发布计划")
    expect(draft).to_have_value("保留这段草稿")
    action("取消置顶")
    expect(titles.first).to_have_text("搜周末去哪儿")
    demo_states()
    expect(topic("回评论节奏")).to_contain_text("失败")
    expect(topic("搜周末去哪儿")).to_contain_text("已完成")
    expect(topic("下周发布计划")).to_contain_text("执行中")
    expect(loc(".toast")).not_to_be_visible()
    page.screenshot(path=out/"time.png")
    view("项目")
    button("普通").click()
    loc(".theme-trigger").first.click()
    expect(loc(".cl .lead .loop-mark")).to_be_visible()
    page.screenshot(path=out/"projects.png")
    for w in (1100, 880, 620):
        page.set_viewport_size({"width": w, "height": 820})
        assert loc(".cl-list").evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        button("收起话题侧栏").click()
        collapsed()
        button("展开话题侧栏").press("Enter")
        expect(button("收起话题侧栏")).to_be_focused()
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
    page.screenshot(path=out/"small.png")
    page.set_viewport_size({"width": 390, "height": 844})
    page.goto(base.rstrip("/") + "/mobile.html?mock")
    loc(".m-tabs").get_by_text("对话", exact=True).click()
    button("‹ 对话").click()
    loc(".m-page .m-card").filter(has_text="回评论节奏").click()
    button("置顶").click()
    expect(button("取消置顶")).to_be_visible()
    button("归档").click()
    expect(button("取消归档")).to_be_visible()
    button("‹ 对话").click()
    expect(loc(".m-page .m-card")).to_have_count(1)
    loc(".m-page .m-card").first.click()
    button("取消归档").click()
    button("‹ 对话").click()
    expect(loc(".m-page .m-card").first).to_contain_text("置顶 · 回评论节奏")
    assert not errors, errors
    print("PASS project/time, pin, archive, cancel, retry, drafts, task status, width, collapse, reload and mobile")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge" if sys.platform == "win32" else "chrome")
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        try:
            run(page, sys.argv[1])
        except Exception:
            page.screenshot(path="output/thread-list/failure.png")
            raise
        finally:
            browser.close()
