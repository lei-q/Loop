"""Run against pnpm dev. Isolated browser profiles and mock IPC only."""
from pathlib import Path
import os
import re
import sys
import tempfile
from playwright.sync_api import sync_playwright, expect

base = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:5173").rstrip("/")
outputs = Path(sys.argv[2]) if len(sys.argv) > 2 else None
if outputs:
    outputs.mkdir(parents=True, exist_ok=True)


def run(browser, temp, theme, width):
    page = browser.new_page(viewport={"width": width, "height": 830})
    page.set_default_timeout(6500)
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.add_init_script("localStorage.setItem('loop-theme','" + theme + "')")
    page.add_init_script("localStorage.setItem('loop.phone-display','embedded')")
    page.goto(base + "/?mock")
    loc = page.locator
    click = lambda selector: loc(selector).click()
    rail = '.rail [title="AIGC"]'
    cards = loc(".ag-card")
    stage = loc(".ag-stage")

    def shot(name):
        if outputs:
            page.screenshot(path=outputs / (theme + "-" + name + ".png"))

    def enter():
        if loc(rail).count():
            click(rail)
        else:
            click('.rail [title="切换空间"]')
            loc('.space-menu-item').filter(has_text="AIGC").click()
        stage.wait_for()
        assert stage.evaluate("el => el.clientHeight===el.closest('main').clientHeight")
        expect(loc('[aria-label="导入本机素材"]')).to_have_count(0)
        expect(loc('[aria-label="从 LOOP 或文件夹导入"]')).to_have_count(0)

    def create(kind, text, at_canvas=False, connect=False, complete=True):
        if at_canvas or not loc(".ag-actions .ag-primary").count():
            r = stage.bounding_box()
            opened = False
            obstacles = [card.bounding_box() for card in loc(".ag-card").all()]
            for rx, ry in [(x, y) for y in (.20, .34, .50, .66, .82) for x in (.18, .34, .50, .66, .82)]:
                x, y = r["x"] + r["width"] * rx, r["y"] + r["height"] * ry
                if any(box and box["x"] <= x <= box["x"] + box["width"] and box["y"] <= y <= box["y"] + box["height"] for box in obstacles):
                    continue
                page.mouse.dblclick(x, y)
                if loc(".ag-compose").count():
                    opened = True
                    break
            assert opened
        else:
            click(".ag-actions .ag-primary")
        if connect:
            card_box = loc(".ag-card").last.bounding_box()
            compose_box = loc(".ag-compose").bounding_box()
            page.mouse.move(card_box["x"] + card_box["width"] / 2, card_box["y"] + card_box["height"] / 2)
            page.mouse.down()
            page.mouse.move(compose_box["x"] + compose_box["width"] / 2, compose_box["y"] + compose_box["height"] / 2, steps=8)
            page.mouse.up()
            expect(loc(".ag-compose-link")).to_have_count(1)
        loc(".ag-compose header button").nth(kind).click()
        expect(loc(".ag-compose .ag-primary")).to_be_disabled()
        loc(".ag-compose textarea").fill(text)
        expect(loc(".ag-compose")).to_contain_text("演示素材")
        linked = loc(".ag-compose-link").count()
        click(".ag-compose .ag-primary")
        if linked:
            expect(loc(".ag-root")).to_have_attribute("data-generating", "true")
        if loc(".ag-compose").count() and complete:
            if text == "failure":
                expect(loc(".ag-compose")).to_contain_text("生成失败")
                return
            expect(loc(".ag-compose")).to_contain_text(re.compile("正在生成|生成完成"))
            expect(loc(".ag-compose")).to_contain_text("生成完成")
            click(".ag-compose .ag-primary")

    enter()
    expect(loc(".ag-empty")).to_be_visible()
    expect(loc(".ag-empty .ag-primary")).to_have_count(0)
    expect(loc(".ag-history button").first).to_be_disabled()
    loc(".ag-tools button").first.hover()
    assert loc(".ag-tool").first.evaluate("e=>e.offsetWidth===e.offsetHeight && e.offsetWidth>=32")
    shot("empty")
    create(0, "窗前的晨光", at_canvas=True)
    expect(loc(".ag-card img")).to_be_visible()
    cards.first.dblclick()
    expect(loc(".ag-preview")).to_contain_text("窗前的晨光")
    with page.expect_download() as d:
        click(".ag-preview .ag-primary")
    image = temp / "窗前.png"
    d.value.save_as(image)
    assert image.read_bytes().startswith(b"\x89PNG")
    page.keyboard.press("Escape")
    expect(loc(".ag-preview")).to_have_count(0)
    page.evaluate("""() => {
      window.submits = [];
      const host=window.__TAURI_INTERNALS__, invoke=host.invoke;
      host.invoke=(cmd,a)=>{
        if(cmd==='aigc_generate'){
          window.submits.push([a.request.kind,a.images.length]);
          if(a.request.prompt==='failure') return Promise.reject('测试失败，未提交');
        }
        return invoke(cmd,a);
      }
    }""")
    create(1, "镜头向右平移", at_canvas=True, connect=True)
    click('.rail [title="今天"]')
    expect(stage).to_have_count(0)
    enter()
    video = loc(".ag-card video")
    expect(video).to_have_count(1)
    assert page.evaluate("submits") == [["video", 1]]
    expect(loc(".ag-lines path")).to_have_count(1)
    page.wait_for_function("document.querySelector('.ag-card video')?.videoWidth > 0")
    video.evaluate("v=>v.play()")
    page.wait_for_function("document.querySelector('.ag-card video').currentTime > 0")
    create(2, "早上好", at_canvas=True, connect=True)
    audio = loc(".ag-card audio")
    expect(audio).to_have_count(1)
    audio.evaluate("a=>a.play()")
    page.wait_for_function("document.querySelector('.ag-card audio').currentTime > 0")
    page.wait_for_timeout(160)
    click('[aria-label="显示全部素材"]')
    expect(cards).to_have_count(3)
    expect(loc(".ag-heading")).to_contain_text("已存本机")
    shot("mix")
    click(".theme-trigger")
    page.keyboard.press("Control+a")
    click('[aria-label="整齐排列"]')
    click('[aria-label="组合"]')
    expect(loc(".ag-card[data-group]")).to_have_count(3)
    click(".ag-actions .ag-primary")
    expect(loc(".ag-compose .ag-ref-remove")).to_have_count(1)
    expect(loc(".ag-compose")).to_contain_text("3 项 · 编组拼合")
    expect(loc(".ag-compose-link")).to_have_count(3)
    page.keyboard.press("Escape")
    box = cards.first.bounding_box()
    px, py = box["x"]+box["width"]/2, box["y"]+box["height"]/2
    page.mouse.move(px,py)
    page.mouse.down()
    page.mouse.move(px+34,py+10,steps=4)
    page.mouse.up()
    expect(loc('.ag-card[data-selected="true"]')).to_have_count(3)
    assert abs(cards.first.bounding_box()["x"]-box["x"]-34)<2
    page.keyboard.press("Control+z")
    assert abs(cards.first.bounding_box()["x"]-box["x"])<2
    page.keyboard.press("Control+Shift+z")
    assert abs(cards.first.bounding_box()["x"]-box["x"]-34)<2
    page.keyboard.press("Control+a")
    click('[aria-label="解组"]')
    page.keyboard.press("Delete")
    click(".ag-confirm button:first-child")
    expect(cards).to_have_count(3)
    page.keyboard.press("Delete")
    click(".ag-confirm .ag-error")
    expect(cards).to_have_count(0)
    page.keyboard.press("Control+z")
    expect(cards).to_have_count(3)
    page.mouse.move(px,py)
    old = loc(".ag-percent").inner_text()
    page.mouse.wheel(0, 200)
    expect(loc(".ag-percent")).not_to_have_text(old)
    click('[aria-label="平移画布 (H)"]')
    st = stage.bounding_box()
    before = cards.first.bounding_box()["x"]
    page.mouse.move(st["x"]+102,st["y"]+200)
    page.mouse.down()
    page.mouse.move(st["x"]+148,st["y"]+210,steps=3)
    page.mouse.up()
    assert abs(cards.first.bounding_box()["x"]-before-46)<2
    page.wait_for_timeout(220)
    last = loc(".ag-world").get_attribute("style")
    page.reload()
    enter()
    expect(cards).to_have_count(3)
    expect(loc(".ag-card img")).to_have_count(1)
    expect(audio).to_have_count(1)
    expect(video).to_have_count(1)
    expect(loc(".ag-world")).to_have_attribute("style",last)
    page.evaluate("""async () => {
      let b=await (await fetch(document.querySelector('.ag-card img').src)).blob();
      const dt=new DataTransfer();
      dt.items.add(new File([b],'clipboard.png',{type:b.type}));
      document.body.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true}));
      document.querySelector('.ag-root').dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,clientX:350,clientY:300}));
    }""")
    click('[aria-label="显示全部素材"]')
    expect(loc(".ag-heading")).to_contain_text("5 个素材")
    originals = temp / "studio"
    (originals/"uploads").mkdir(parents=True)
    (originals/"media").mkdir()
    (originals/"settings.json").write_text("{}")
    for key, dest in [("audio",originals/"uploads"/"voice.wav"),("video",originals/"media"/"clip.webm")]:
        click('[aria-label="显示全部素材"]')
        loc('.ag-card[data-kind="'+key+'"] .ag-label').click()
        with page.expect_download() as dl:
            click('.ag-actions [aria-label="下载原文件"]')
        dl.value.save_as(dest)
        assert dest.stat().st_size > 0
    page.evaluate("""async () => {
      const host=window.__TAURI_INTERNALS__, old=host.invoke;
      const canvas = document.createElement('canvas');
      const img = document.querySelector('.ag-card img');
      canvas.getContext('2d').drawImage(img,0,0);
      host.invoke=(cmd,args)=>cmd==='creative_items'?Promise.resolve([{id:5,cover:canvas.toDataURL(),note:'橱窗素材'}]):old(cmd,args)
    }""")
    # Direct canvas drop is the only import entry point. The creative cover
    # bridge remains covered by the host integration tests.
    page.keyboard.press("Escape")
    page.evaluate("""() => {
      window.calls=0;
      const host=window.__TAURI_INTERNALS__, old=host.invoke;
      host.invoke=(cmd,args) => {
        if(cmd==='aigc_generate'){ window.calls++; return Promise.reject('测试失败，未提交'); }
        return old(cmd,args);
      };
    }""")
    create(0, "failure", at_canvas=True)
    expect(loc(".ag-state")).to_contain_text("测试失败")
    loc(".ag-state button").first.press("Enter")
    expect(loc(".ag-compose textarea")).to_have_value("failure")
    page.keyboard.press("Escape")
    assert page.evaluate("window.calls")==1
    for w,h in [(2200,830),(2200,1340),(900,1250),(700,770),(width,830)]:
        page.set_viewport_size({"width":w,"height":h})
        click('[aria-label="显示全部素材"]')
        expect(cards).to_have_count(6)
        assert loc(".ag-root").evaluate("e=>e.clientWidth===e.scrollWidth && e.clientHeight===e.scrollHeight")
        if w==700:
            shot("narrow")
    click(".rail-resize")
    expect(stage).to_be_visible()
    click(".rail-resize")
    shot("result")
    click('[aria-label="显示全部素材"]')
    page.keyboard.press("Escape")
    page.keyboard.press("Control+a")
    page.keyboard.press("Delete")
    click(".ag-confirm .ag-error")
    expect(loc(".ag-empty")).to_be_visible()
    expect(loc(".ag-heading")).to_contain_text("已存本机")
    page.reload()
    enter()
    expect(cards).to_have_count(0)
    # Simulate an accepted video task whose model is still running at reload.
    page.evaluate("""() => {
      const host=window.__TAURI_INTERNALS__, old=host.invoke;
      host.invoke=(cmd,a)=>cmd==='aigc_video'?Promise.resolve(new ArrayBuffer(0)):old(cmd,a)
    }""")
    create(1, "继续查询", at_canvas=True, complete=False)
    page.wait_for_timeout(950)
    expect(loc(".ag-state")).to_contain_text("正在生成")
    page.reload()
    enter()
    expect(video).to_have_count(1)
    expect(loc(".ag-state")).to_have_count(0)
    click('.rail [title="切换空间"]')
    click('.space-menu-manage')
    tile = loc('[data-space="aigc"]')
    tile.get_by_title("从左侧栏移除").click()
    tile.get_by_text("确认移除").click()
    expect(loc(rail)).to_have_count(0)
    tile.get_by_text("添加空间").click()
    tile.get_by_text("打开画布").click()
    expect(video).to_have_count(1)
    click(".dock-trigger")
    loc(".dock .ph").first.click()
    expect(loc(".frame.embedded-phone")).to_be_visible()
    embedded_stage = stage.bounding_box()
    page.mouse.dblclick(embedded_stage["x"] + embedded_stage["width"] * .84, embedded_stage["y"] + embedded_stage["height"] * .78)
    popup = loc(".ag-compose").bounding_box()
    canvas = stage.bounding_box()
    assert popup["x"]>=canvas["x"] and popup["x"]+popup["width"]<=canvas["x"]+canvas["width"]
    shot("embedded")
    assert not errors, errors
    page.close()
    print(theme, "passed", flush=True)


with sync_playwright() as p, tempfile.TemporaryDirectory() as folder:
    browser = p.chromium.launch(channel=os.environ.get("LOOP_BROWSER","msedge"))
    for theme, width in [("dark",1440), ("light",920)]:
        dest = Path(folder)/theme
        dest.mkdir()
        run(browser, dest,theme,width)
    browser.close()
