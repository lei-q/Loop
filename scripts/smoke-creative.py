"""Check the creative wall against a local Vite mock host."""
import sys
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from playwright.sync_api import expect, sync_playwright


def check_wall_states(page, base, theme):
    page.set_default_timeout(5000)
    page.set_viewport_size({"width": 690, "height": 720})
    page.add_init_script("localStorage.setItem('loop-theme','"+theme+"')")
    page.goto(base.rstrip("/") + "/?mock")
    page.locator(".rail").wait_for()
    page.evaluate("""()=>{
      const host=window.__TAURI_INTERNALS__, original=host.invoke;
      window.mode="loading";
      host.invoke=async (cmd,args)=>{
        if(cmd==="creative_items"){
          if(mode==="loading") await new Promise(r=>window.loaded=r);
          if(mode==="empty") return [];
          if(mode==="failed") throw Error("List failed");
          const items=await original(cmd,args);
          return Array.from({length:40},(_,i)=>({...items[i%items.length],id:i+1}));
        }
        if(cmd==="creative_read")return {content:{kind:"Post",author:"Writer",title:"Journal",
          blocks:[{kind:"unstyled",text:"https://example.org/docs "+"words ".repeat(args.id===1?2:1600)}]},total:0};
        if(cmd==="plugin:opener|open_url") {window.attempted=args.url;throw Error("Offline");}
        return original(cmd,args);
      };
    }""")
    rail=page.locator('.rail [title="创意"]')
    rail.click()
    page.wait_for_function("!!window.loaded")
    trigger=page.locator(".idea-platform > button")
    total=page.locator(".idea-total")
    expect(trigger).to_be_disabled()
    expect(total).to_have_count(0)
    page.evaluate("mode='empty';loaded()")
    expect(total).to_have_text("已收录 0 篇")
    for mode in ("failed","populated"):
        page.locator('.rail').get_by_text("设置",exact=True).click()
        expect(trigger).to_have_count(0)
        page.evaluate("value=>window.mode=value",mode)
        rail.click()
        if mode=="failed":
            expect(page.locator(".ideas > [role=alert]")).to_have_text("Error: List failed")
            expect(total).to_have_count(0)
    expect(total).to_have_text("已收录 40 篇")
    trigger.click()
    page.get_by_role("menuitemradio",name="Instagram").hover()
    page.keyboard.press("Escape")
    expect(trigger).to_be_focused()
    pos=total.bounding_box()
    assert pos["x"] > 500 and pos["y"] > 640
    page.mouse.move(360,455)
    page.mouse.wheel(0,600)
    page.wait_for_function("document.querySelector('.main').scrollTop > 0")
    assert total.bounding_box()==pos
    page.locator(".main").evaluate("el=>el.scrollTop=0")
    heights=[]
    for n in (0,1):
        page.locator(".idea-detail").nth(n).click()
        reader=page.locator(".idea-reading[open]")
        link=reader.get_by_role("link")
        expect(link).to_be_visible()
        link.click()
        page.wait_for_function("attempted==='https://example.org/docs'")
        expect(reader.locator(".reading-notice")).to_contain_text("无法打开链接")
        expect(reader).to_be_visible()
        assert reader.evaluate("d=>d.scrollWidth<=d.clientWidth")
        heights.append(reader.bounding_box()["height"])
        page.keyboard.press("Escape")
        expect(total).to_have_text("已收录 40 篇")
    assert heights[0] < heights[1] < 720
    print(theme, "wall and reader states passed",heights)


def run(page, base):
    page.set_default_timeout(6000)
    page.goto(base.rstrip("/") + "/?mock")
    page.locator(".rail").wait_for()
    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("Only runs in a mock host");
      const host = window.__TAURI_INTERNALS__, invoke = host.invoke;
      const cover = (w,h) => "data:image/svg+xml," + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'"><rect width="100%" height="100%" fill="teal"/></svg>');
      const items = [
        ["xhslink.com/o/note", "这是一篇笔记", cover(408,680)],
        ["b23.tv/video", "这是一个视频", cover(680,382)],
        ["www.bilibili.com/video/BV123", "暂时没有封面", null],
      ].map(([url,note,cover],id) => ({
        id:id+1, links:["https://"+url], note, cover, createdAt: Date.now(), feishu:true, favorite:false,
      }));
      window.readCount = 0;
      window.opened = [];
      host.invoke = async (cmd,args) => {
        if (cmd==="plugin:opener|open_url") {window.opened.push(args.url);return;}
        if (cmd === "creative_items") return items;
        if (cmd === "creative_read") {
          window.readCount++;
          if (args.id !== 1) throw Error("Unavailable");
          return {
            content: { title: "公开笔记", blocks: [{kind:"unstyled", text:"第一段正文"},
              {kind:"unstyled", text:"文档 https://example.org/test?q=1&v=2。 www.example.com。"},
              {kind:"unstyled", text:"Read more",styles:[{style:"LINK",href:"https://example.org/next",offset:5,length:4}]},
              {kind:"unstyled",text:"unsafe",styles:[{style:"LINK",href:"javascript:alert(1)",offset:0,length:6}]}], author: "作者", kind: "笔记" },
            quote: { title: "引用文章", blocks: [
              {kind:"header-two",text:"Heading"},{kind:"image",image:0,text:"插图"},
              {kind:"unstyled",text:"第二段正文"},{kind:"ordered-list-item",text:"Read me"},
              {kind:"code-block",text:"code()"},
            ], author: "作者", kind: "文章" },
            total: 1,
          };
        }
        if (cmd === "creative_photo") return cover(320,320);
        if (cmd === "creative_stage") {
          window.staged = args.images;
          return args.images.map((_,i)=>"/mock/creative-"+i+".jpg");
        }
        if (cmd === "creative_translate") return args.parts.map(t => t==="Heading"?"标题":"阅读");
        return invoke(cmd,args);
      };
    }""")
    page.locator('.rail [title="创意"]').click()
    wall = page.locator(".idea-wall")
    expect(wall.locator(".idea-card")).to_have_count(3)
    expect(page.locator(".idea-total")).to_have_text("已收录 3 篇")
    expect(wall.locator(".idea-art")).to_have_count(2)
    page.wait_for_function("""() => [...document.querySelectorAll('.idea-wall img')]
        .every(img => img.complete && img.naturalWidth > 0)""")
    logos = wall.locator(".idea-meta img")
    assert logos.evaluate_all("imgs => imgs.map(i => i.alt)") == ["小红书", "哔哩哔哩", "哔哩哔哩"]
    assert logos.nth(0).get_attribute("src") != logos.nth(1).get_attribute("src")
    expect(wall.locator(".idea-meta b")).to_have_count(0)
    styles = wall.locator(".idea-copy strong").evaluate_all("""titles => titles.map(t => {
        const s = getComputedStyle(t);
        return [s.fontSize,s.fontWeight,s.lineHeight];
    })""")
    assert len(styles) == 3 and all(style == styles[0] for style in styles), styles
    dialog = page.locator("dialog[open]")
    for _ in range(2):
        wall.locator(".idea-detail").first.click()
        expect(dialog.locator(".reading-text")).to_contain_text("第一段正文")
        expect(dialog.locator(".reading-text a")).to_have_count(3)
        dialog.get_by_role("link",name="more").click()
        dialog.get_by_role("link",name="https://example.org/test").click()
        assert page.evaluate("window.opened.slice(-2)") == ["https://example.org/next","https://example.org/test?q=1&v=2"]
        expect(dialog.get_by_role("link",name="www.example.com")).to_have_attribute("href","https://www.example.com/")
        expect(dialog.locator(".reading-quote")).to_contain_text("第二段正文")
        expect(dialog.locator(".reading-quote h3 + figure + p")).to_contain_text("第二段正文")
        dialog.get_by_role("button", name="翻译成中文").click()
        expect(dialog.get_by_role("link",name="more")).to_be_visible()
        expect(dialog.locator(".reading-quote h3")).to_have_text("标题")
        expect(dialog.locator(".reading-quote ol li")).to_have_text("阅读")
        expect(dialog.locator(".reading-quote code")).to_have_text("code()")
        dialog.get_by_role("button", name="原文",exact=True).click()
        expect(dialog.locator(".reading-quote h3")).to_have_text("Heading")
        dialog.locator(".reading-zoom").click()
        expect(page.locator(".reading-lightbox[open] img")).to_be_visible()
        page.keyboard.press("Escape")
        expect(dialog.locator(".reading-quote")).to_be_visible()
        dialog.get_by_label("关闭", exact=True).click()
    assert page.evaluate("window.readCount") == 1
    wall.locator(".idea-detail").last.click()
    expect(dialog.get_by_role("button", name="刷新")).to_be_visible()
    expect(dialog.get_by_role("button", name="打开原帖")).to_be_visible()
    expect(dialog.locator(".reading-error")).to_be_visible()
    short_height = dialog.evaluate("d=>d.offsetHeight")
    dialog.get_by_label("关闭").click()
    wall.locator(".idea-detail").first.click()
    page.wait_for_function("document.querySelector('dialog[open]')?.style.getPropertyValue('--reader-height')")
    assert dialog.evaluate("d=>d.clientHeight<innerHeight && d.clientWidth<innerWidth")
    assert dialog.evaluate("d=>d.offsetHeight") > short_height
    assert dialog.locator(".reading-text").evaluate("e=>parseFloat(getComputedStyle(e).lineHeight)<28")
    dialog.get_by_text("想法与封面",exact=True).click()
    expect(dialog.get_by_label("我的想法")).to_have_value("这是一篇笔记")
    dialog.get_by_text("收起",exact=True).click()
    dialog.get_by_text("引用整帖",exact=True).click()
    expect(dialog.locator(".reading-chip button").first).to_have_attribute("title",re.compile("第一段正文"))
    dialog.get_by_label("移除引用 1").click()
    dialog.locator(".reading-text p").first.evaluate("""p=>{
      const r=document.createRange(); r.setStart(p.firstChild,1); r.setEnd(p.firstChild,4);
      const s=getSelection(); s.removeAllRanges();s.addRange(r);
      p.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
    }""")
    dialog.get_by_role("button",name="引用选文").click()
    dialog.locator(".reading-photo").hover()
    dialog.get_by_role("button",name="引用图片").click()
    expect(dialog.locator(".reading-chip")).to_have_count(2)
    count = 1
    if shutil.which("ffmpeg"):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)/"test.mp4"
            subprocess.run(["ffmpeg","-v","error","-f","lavfi","-i","testsrc2=size=320x180:duration=3:rate=20","-an","-c:v","libx264",str(path)],check=True)
            dialog.locator(".reading-tray input").set_input_files(path)
            dialog.get_by_label("起点秒数").fill("0.5")
            dialog.get_by_label("终点秒数").fill("2.1")
            dialog.get_by_label("拖动起点").press("ArrowRight")
            expect(dialog.get_by_label("起点秒数")).to_have_value("0.6")
            dialog.get_by_label("拖动起点").press("ArrowLeft")
            dialog.get_by_text("循环预览").click()
            expect(dialog.get_by_text("停止预览")).to_be_visible()
            dialog.get_by_text("停止预览").click()
            dialog.get_by_text("引用片段").click()
            expect(dialog.locator(".reading-chip")).to_have_count(3)
            expect(dialog.locator(".reading-chip").last).to_contain_text("0:00.5 – 0:02.1")
            dialog.get_by_text("收起视频").click()
            expect(dialog.locator("video")).to_have_count(0)
            dialog.locator(".reading-chip").last.locator("button").first.click()
            expect(dialog.get_by_text("停止预览")).to_be_visible()
            expect(dialog.get_by_label("起点秒数")).to_have_value("0.5")
            expect(dialog.get_by_label("终点秒数")).to_have_value("2.1")
            dialog.locator(".reading-tray button.pri").click()
            expect(page.locator(".topic-context")).to_contain_text("0:00.5 – 0:02.1")
            count += 3
    else:
        dialog.locator(".reading-tray button.pri").click()
    context = page.locator(".topic-context")
    expect(context).to_contain_text("一段正")
    expect(context).not_to_contain_text("第一段正文")
    expect(context).not_to_contain_text("第二段正文")
    expect(context).to_contain_text("xhslink.com/o/note")
    expect(page.locator(".cchip")).to_have_count(count)
    assert page.evaluate("n=>new Set(window.staged).size===n && staged.every(s=>s.startsWith('data:image/jpeg;base64,'))",count)
    page.keyboard.press("Escape")
    print("Reading selections, draft and attachments passed",count)
    trigger=page.get_by_role("button",name="来源平台")
    trigger.click()
    menu=page.get_by_role("menu",name="来源平台")
    expect(menu.locator("img")).to_have_count(2)
    assert not menu.inner_text().strip()
    page.keyboard.press("Escape")
    expect(menu).not_to_be_visible()
    trigger.click()
    menu.get_by_role("menuitemradio",name="哔哩哔哩").click()
    expect(trigger.locator("img")).to_have_attribute("alt","哔哩哔哩")
    expect(page.locator(".idea-total")).to_have_text("当前 2 篇 · 已收录 3 篇")
    expect(wall.locator(".idea-card")).to_have_count(2)
    wall.locator(".idea-detail").last.click()
    expect(dialog.locator(".reading-error")).to_be_visible()
    page.keyboard.press("Escape")
    expect(wall.locator(".idea-card")).to_have_count(2)
    page.get_by_label("搜索创意").fill("no matches")
    expect(page.locator(".idea-total")).to_have_text("当前 0 篇 · 已收录 3 篇")
    page.get_by_text("清除筛选").click()
    expect(wall.locator(".idea-card")).to_have_count(3)
    print("Creative wall passed", styles[0])
    page.locator(".ideas").get_by_role("button", name="飞书收录").click()
    bots = page.locator(".feishu-bot")
    for i, (app, label) in enumerate([("cli_first", "个人号"), ("cli_second", "工作号")]):
        if i:
            page.get_by_role("button", name="添加机器人").click()
        page.get_by_text("手动设置与排查", exact=True).click()
        if i:
            page.get_by_label("机器人所属平台").select_option("lark")
        page.get_by_placeholder("cli_…").fill(app)
        page.get_by_placeholder("请输入应用密钥").fill("demo-only")
        page.get_by_role("button", name="保存并连接").click()
        expect(bots).to_have_count(i + 1)
        page.get_by_label("机器人备注名").fill(label)
        page.get_by_role("button", name="保存备注").click()
        expect(bots.nth(i)).to_contain_text(label)
        expect(bots.nth(i)).to_contain_text("Lark" if i else "飞书")
    page.get_by_role("button", name="添加机器人").click()
    page.get_by_text("手动设置与排查", exact=True).click()
    page.get_by_placeholder("cli_…").fill("cli_first")
    page.get_by_placeholder("请输入应用密钥").fill("demo-only")
    page.get_by_role("button", name="保存并连接").click()
    expect(page.get_by_role("alert")).to_contain_text("机器人已连接")
    expect(bots).to_have_count(2)
    bots.first.click()
    expect(page.get_by_label("机器人备注名")).to_have_value("个人号")
    page.once("dialog", lambda dialog: dialog.accept())
    page.get_by_role("button", name="断开此机器人并清除凭证").click()
    expect(bots).to_have_count(1)
    expect(bots.first).to_contain_text("工作号")
    expect(page.get_by_role("button", name="打开Lark机器人")).to_be_visible()
    expect(page.get_by_label("机器人备注名")).to_have_value("工作号")
    print("Multiple Feishu bots passed")
    # Mount the independent reader entry in a second webview with a local
    # command shim. Keep the real cross-window draft and acknowledgement path.
    reader = page.context.new_page()
    reader.set_default_timeout(5000)
    reader.add_init_script("""
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = {
        metadata:{currentWindow:{label:'reader-33'},currentWebview:{label:'reader-33'}},
        invoke:async (cmd,args) => {
          if(cmd==='creative_items' && args.id===33) return [{id:33,links:['https://example.org/a'],note:'Memo'}];
          if(cmd==='creative_read') return {content:{author:'Writer',kind:'Post',title:'Example',
            blocks:[{kind:'unstyled',text:'Standalone reader'}]},total:0};
          if(cmd==='plugin:window|close') window.closedReader=true;
        }
      };
    """)
    reader.goto(base.rstrip("/")+"/index.html")
    expect(reader.locator(".reading-text")).to_contain_text("Standalone reader")
    reader.get_by_text("引用整帖").click()
    reader.locator(".reading-tray button.pri").click()
    expect(reader.get_by_text("已加入对话草稿")).to_be_visible()
    expect(page.locator(".topic-context")).to_contain_text("Standalone reader")
    expect(page.locator(".topic-context")).to_contain_text("Memo")
    reader.get_by_label("关闭",exact=True).click()
    reader.wait_for_function("window.closedReader")
    reader.close()
    print("Independent reader and cross-window draft passed")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        base=sys.argv[1] if len(sys.argv) > 1 else "http://localhost:5173"
        run(browser.new_context().new_page(),base)
        for theme in ("light","dark"):
            check_wall_states(browser.new_context().new_page(),base,theme)
        browser.close()
