"""Desktop mock only. Check the brand mark and what Loop may claim from each signal."""
import sys
from playwright.sync_api import expect, sync_playwright


def run(page, url):
    page.set_default_timeout(6000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(url.rstrip("/") + "/?mock&sma=ready")
    loc = page.locator
    mark = loc(".canvas-trigger .loop-mark")
    face = loc(".today-title-line .loop-mark")
    headline = loc(".today-brief")

    def mood(value, animation=None):
        for icon in (mark, face):
            expect(icon).to_have_attribute("data-mood", value)
            names = icon.evaluate("e=>e.getAnimations({subtree:true}).map(a=>a.animationName)")
            assert (animation in names if animation else not names), (value, names)

    expect(headline).to_contain_text("7 件事")
    expect(loc("#cycle-w1")).to_contain_text("这条值得试试")
    expect(face).to_have_attribute("data-face", "concerned")
    mood("waiting", "mark-tap")
    verify = loc("#cycle-w3")
    expect(verify).to_contain_text("待核实公开")
    expect(verify).not_to_contain_text("发出去了")
    confirm = verify.get_by_role("button", name="已核实公开")
    expect(confirm).to_be_disabled()
    verify.get_by_label("核实依据").fill("在页面核对了账号、作品和公开范围")
    confirm.click()
    expect(loc(".toast")).to_contain_text("你已核实公开")
    mood("completed", "mark-close")
    mood("waiting", "mark-tap")
    loc(".roster-row").filter(has_text="@小鹿的厨房").click()
    expect(loc(".account-collection")).to_contain_text("更新了粉丝数")
    loc(".acctpage .tabs button").filter(has_text="内容").click()
    expect(loc(".acctpage")).to_contain_text("有人在聊《周末早午餐》了，已有 96 条评论")
    loc('.rail [title="今天"]').click()
    mood("waiting", "mark-tap")

    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("mock host required");
      const host=window.__TAURI_INTERNALS__, invoke=host.invoke;
      window.scene={};
      window.change=patch=>{Object.assign(scene,patch); window.__mockEmit("loop://changed",null)};
      host.invoke=async(cmd,args)=>{
        const r=await invoke(cmd,args);
        if(cmd==="loop_assigned")return {...r,oneOffs:[],upcoming:scene.running?
          [{id:"mobile",phoneId:"A",status:"running",skillId:"xhs.read_stats"}]:[]};
        if(cmd==="loop_browser"&&args.action.op==="list")
          return {...r,work:scene.web?[{id:"web",goal:"核对网页",state:scene.web,platform:"web",updated:Date.now(),activeMs:0}]:[]};
        if(cmd!=="loop_today")return r;
        if(scene.offline)throw Error("snapshot unavailable");
        const original=r.drafts.find(x=>x.kind==="reply");
        const drafts=(scene.names||[]).map((user,i)=>({...original,id:"repeated"+i,
          accountId:scene.split&&i===2?"shuyu":original.accountId,
          context:{comment:{user,text:"怎么调酱汁"+(i?"?":"？")}}}));
        const accounts=r.accounts.map((a,i)=>({...a,status:!i&&scene.hot?"hot":"ok",
          statusNote:"",followers:!i?10012:10,delta:!i?scene.delta:null}));
        const recent=scene.done?[{...r.recent[0],id:"new",status:"done",endedAt:scene.done}]:[];
        const work=scene.idea ? [{...r.cycle.work.find(w=>w.state==="idea"),id:"new-idea",updatedAt:scene.idea}] : [];
        const asks=work.map(w=>({id:w.id,kind:"suggest",accountId:w.accountId,payload:{cycleId:w.id}}));
        return {...r,accounts,asks,drafts,recent,done24h:recent.length,failed24h:0,cycle:{...r.cycle,work}};
      };
      change({delta:null});
    }""")

    def change(**patch):
        page.evaluate("x=>change(x)", patch)

    mood("idle", "mark-breathe")
    expect(headline).not_to_contain_text("1 万")
    change(delta=12)
    expect(headline).to_contain_text("12 位粉丝")
    expect(headline).not_to_contain_text("1 万")
    change(delta=13)
    expect(headline).to_contain_text("粉丝到 1 万了")
    expect(face).to_have_attribute("data-face", "happy")
    change(delta=None, running=True)
    mood("observing", "mark-turn")
    change(hot=True)
    mood("opportunity", "mark-wave")
    expect(headline).to_contain_text("互动涨得快")
    expect(headline).not_to_contain_text("有人在聊")
    mood("observing", "mark-turn")
    change(running=False, done=page.evaluate("Date.now()"))
    mood("completed", "mark-close")
    mood("idle", "mark-breathe")
    change(idea=page.evaluate("Date.now()"))
    mood("opportunity", "mark-wave")
    mood("waiting", "mark-tap")
    change(idea=None,names=["甲","乙","丙"], split=True)
    expect(headline).to_contain_text("3 件事")
    expect(loc(".reply-question")).to_have_count(0)
    change(names=["甲","甲","乙","乙"], split=False)
    expect(headline).to_contain_text("4 件事")
    expect(loc(".reply-question")).to_have_count(0)
    change(names=["甲","乙","丙"])
    expect(loc(".reply-question")).to_contain_text("3 条待回评论在问同一个问题")
    mood("waiting", "mark-tap")
    page.emulate_media(reduced_motion="reduce")
    loc(".theme-trigger").click()
    expect(loc(".loop.light")).to_be_visible()
    page.set_viewport_size(dict(width=900,height=700))
    mood("waiting")
    change(names=[], web="waiting")
    expect(headline).to_contain_text("1 件事")
    expect(loc(".brief-sub .seg button").first).to_contain_text("待办 · 1")
    mood("waiting")
    change(web="running")
    mood("observing")
    change(web="done")
    mood("completed")
    mood("idle")
    change(hot=False,web=None)
    expect(headline.locator(".good-news")).to_have_count(0)
    change(hot=True)
    mood("opportunity")
    mood("idle")
    change(offline=True)
    expect(loc(".load-warning")).to_be_visible()
    assert mark.get_attribute("data-mood") is None
    page.evaluate("scene.offline=false")
    loc(".load-warning button").click()
    mood("idle")
    assert not errors, errors
    print("PASS live marks, evidence, verification, navigation, stale/retry, reduced motion")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge" if sys.platform=="win32" else "chrome")
        run(browser.new_page(viewport=dict(width=1440, height=900)), sys.argv[1])
        browser.close()
