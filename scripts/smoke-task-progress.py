"""Exercise long plans and lack of progress with the local Vite mock and a virtual clock."""
import sys
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright


def run(page, url):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.clock.install()
    page.set_default_timeout(5000)
    page.goto(url.rstrip("/") + "/?mock&sma=ready")
    loc = page.locator
    loc('.rail [title="对话"]').click()
    assert page.evaluate("!!window.__mockEmit")
    page.evaluate("""() => {
      const host = window.__TAURI_INTERNALS__, orig = host.invoke;
      const titles = ["核对账号", "汇总数据", "选出高互动内容", "提炼选题", "核对素材",
        "写好初稿", "生成封面", "整理各平台的发布版本", "核对目标账号", "排期", "核实发布", "复盘"];
      window.steps = titles.map((text,i)=>({
        seq:i+1, text, updatedAt:Date.now(), status:i<7?"done":i===7?"doing":"todo", note:"",errandId:null
      }));
      window.update = () => window.__mockEmit("loop://changed",null);
      host.invoke = (cmd,args) => {
        if (args?.threadId === "t3" && cmd === "loop_thread_plan") return Promise.resolve(structuredClone(window.steps));
        return orig(cmd,args)
      };
    }""")
    loc(".cl .tt").filter(has_text="搜周末").click()
    plan = loc(".plan")
    toggle = plan.locator(".plan-h")
    expect(plan.locator("li")).to_have_count(2)
    expect(plan).to_contain_text("已完成 7/12")
    expect(plan).to_contain_text("下一项")
    expect(plan).to_have_attribute("data-motion", "running")
    pulse = plan.locator(".plan-pulse")
    assert pulse.evaluate('e=>getComputedStyle(e,"::after").animationName') == "plan-sweep"
    plan.screenshot(path="tmp/loop-long-plan.png")
    page.clock.fast_forward(65_000)
    page.evaluate("window.update()")
    page.clock.fast_forward(61_000)
    expect(plan).to_contain_text("2 分钟无更新")
    expect(pulse).to_have_count(0)
    plan.screenshot(path="tmp/loop-quiet-plan.png")
    page.evaluate("steps[7].note='已写好小红书版本';steps[7].updatedAt=Date.now();update()")
    expect(plan).to_have_attribute("data-motion", "running")
    page.emulate_media(reduced_motion="reduce")
    assert pulse.evaluate('e=>getComputedStyle(e,"::after").animationName') == "none"
    page.emulate_media(reduced_motion="no-preference")
    page.evaluate("steps[7].errandId='err1';update()")
    expect(plan).to_contain_text("等你处理")
    page.clock.fast_forward(180_000)
    expect(pulse).to_have_count(0)
    expect(plan).not_to_contain_text("无更新")
    page.evaluate("steps[7].errandId=null;steps[7].updatedAt=Date.now();update()")
    expect(plan).to_have_attribute("data-motion", "running")
    page.evaluate("steps[7].text+='测试长标题'.repeat(22);update()")
    expect(plan).to_contain_text("测试长标题")
    page.locator(".theme-trigger").click()
    page.set_viewport_size({"width": 860, "height": 640})
    expect(plan.locator("li")).to_have_count(2)
    for expanded in [False, True]:
        if expanded:
            toggle.click()
            expect(plan.locator("li")).to_have_count(12)
            expect(plan.locator(".doing")).to_be_in_viewport()
        assert plan.bounding_box()["height"] <= 640 * .24 + 1
        assert plan.evaluate("e=>e.scrollWidth<=e.clientWidth")
        expect(loc("[data-loop-composer]")).to_be_in_viewport()
        assert loc(".cc .msgs").bounding_box()["height"] > 80
        plan.screenshot(path="tmp/loop-plan-narrow-" + str(expanded) + ".png")
    toggle.press("Enter")
    expect(plan.locator("li")).to_have_count(2)
    page.evaluate("steps.forEach(s=>s.status='done');update()")
    expect(plan).to_contain_text("已完成 12/12")
    expect(plan.locator(".plan-l")).to_be_hidden()
    expect(pulse).to_have_count(0)
    # Returning to the topic must not make an old task appear active again.
    loc(".cl .tt").filter(has_text="下周发布计划").click()
    expect(plan).to_have_count(0)
    page.evaluate("steps[11].status='doing';steps[11].updatedAt=Date.now()-305000")
    loc(".cl .tt").filter(has_text="搜周末").click()
    expect(plan).to_contain_text("5 分钟无更新")
    expect(pulse).to_have_count(0)
    page.evaluate("steps[11].updatedAt=Date.now();update()")
    expect(plan).to_have_attribute("data-motion", "running")
    page.set_viewport_size({"width": 1440, "height": 900})
    loc(".canvas-trigger").click()
    loc(".canvas-pop button").filter(has_text="任务进度").click()
    desk = loc("[data-panel=tasks]")
    expect(desk.locator(".desk-task").first).to_be_visible()
    page.evaluate("""()=>{
      window.job = steps => window.__mockEmit("loop://computer-task",{
        id:"quiet",threadId:"t3",goal:"整理报告",status:"running",steps
      });
      job(["读取素材"]);
    }""")
    item = desk.locator('[data-material="computer:quiet"]')
    expect(item).to_contain_text("进行中")
    page.clock.fast_forward(126_000)
    expect(item).to_contain_text("2 分钟无更新")
    page.evaluate('job(["读取素材", "生成初稿"])')
    expect(item).to_contain_text("进行中")
    assert not errors, errors
    print("PASS long checklist, animation, reduced motion, inactivity, waiting, recovery and desktop")


if __name__ == "__main__":
    base = sys.argv[1]
    assert urlparse(base).hostname in ("localhost", "127.0.0.1")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        try:
            run(page, base)
        except Exception:
            page.screenshot(path="tmp/loop-progress-error.png")
            raise
        finally:
            browser.close()
