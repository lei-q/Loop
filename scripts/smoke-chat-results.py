"""Exercise the desktop conversation with the Vite mock and a local video fixture."""
import base64
import subprocess
import sys
from playwright.sync_api import expect, sync_playwright


def run(page, url):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(6000)
    page.goto(url.rstrip("/") + "/?mock&sma=ready")
    loc = page.locator
    loc('.rail [title="对话"]').click()
    expect(loc(".chat-welcome")).to_be_visible()
    expect(loc(".cl .tic,.pinned-day,.morning,.selection-save")).to_have_count(0)
    clip = subprocess.check_output(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
                                    "testsrc2=size=320x180:rate=12", "-t", "2", "-c:v", "libvpx",
                                    "-f", "webm", "-"])
    page.evaluate(r"""clip=>{
        const host=window.__TAURI_INTERNALS__,call=host.invoke,at=Date.now()-60000;
        const report="# 素材检查报告\n\n结论：已检查 4 段素材，建议选用第二段。\n\n| 素材 | 时长 |\n|---|---|\n| 口播 | 12 秒 |";
        const task={threadId:"t2",id:"check",createdAt:at+1,status:"done",steps:["逐条检索"],
          goal:"检查素材并输出表格。"+"内部指令".repeat(90),result:report,model:"internal-test"};
        host.invoke=async(cmd,args)=>{
            if(cmd==="loop_output_text")return "# 字幕核对\n\n内容已校对";
            if(cmd==="loop_workspace_media" && args.path.endsWith("webm"))return clip;
            if(cmd==="loop_workspace_media" && args.path.includes("丢失"))throw Error("missing");
            if(args?.threadId==="t2"){
                if(cmd==="loop_messages")return [
                  {id:"1",role:"user",text:"检查素材并准备成片",at,meta:{localFiles:["/mock/封面.png","/mock/丢失.mov"]}},
                  {id:"long",role:"loop",at:at+1,text:"开头结论。\n\n第二段。\n\n"+"较长的对话记录".repeat(140)},
                  {id:"2",role:"loop",at:at+2,text:"# 素材检查报告\n\n第一版"},
                  {id:"3",role:"loop",at:at+3,text:report},
                  {id:"4",role:"loop",at:at+4,text:"本周建议采用竖版素材，优先检查开头三秒。",steps:["内部指令"]}];
                if(cmd==="loop_computer_tasks")return [task,{...task,id:"export",createdAt:at+3,outputFiles:["/mock/周末.webm","/mock/字幕.md"],result:"已导出成片。"},
                  {...task,id:"live",createdAt:at+5,goal:"整理字幕",status:"running",result:null}];
            }
            return call(cmd,args);
        };
        window.askApproval=(tainted=false)=>window.__mockEmit("loop://approval",{id:"a"+tainted,kind:"computer",server:"Codex",tool:"computer",level:"exec",tainted,
          args:JSON.stringify({reason:"检查素材的时长和画面尺寸，以便选择适合剪辑的片段。",command:"ffprobe -show_streams in.mov",cwd:"D:\\视频素材"})});
    }""", "data:video/webm;base64," + base64.b64encode(clip).decode())
    loc('.cl .tt').filter(has_text="下周发布计划").click()
    expect(loc(".computer-result")).to_have_count(3)
    expect(loc(".ws-toggle")).to_contain_text("产出 3")
    expect(loc(".cl .th.on .ts")).not_to_contain_text("#")
    loc("#msg-long").get_by_text("展开全文").click()
    expect(loc("#msg-long")).to_contain_text("较长的对话记录")
    loc("#msg-long").get_by_text("收起正文").click()
    loc('.output-links button[title="字幕.md"]').click()
    expect(loc(".ws-preview")).to_contain_text("内容已校对")
    page.keyboard.press("Escape")
    expect(loc(".workspace-panel")).to_have_count(0)
    assert "内部指令" not in loc(".msgs").inner_text()
    loc(".result-more").first.click()
    expect(loc(".computer-result .md-table")).to_be_visible()
    loc(".result-more").first.click()
    loc(".ws-toggle").click()
    expect(loc(".ws-media img")).to_be_visible()
    loc('.ws-file[title="封面.png"]').click()
    expect(loc(".ws-photo")).to_be_visible()
    assert loc(".ws-photo").evaluate("e=>e.complete && e.naturalWidth>0")
    page.keyboard.press("Escape")
    loc('.ws-file[title="丢失.mov"]').click()
    expect(loc(".ws-preview")).to_contain_text("无法预览")
    page.keyboard.press("Escape")
    loc('.output-links button[title="周末.webm"]').click()
    page.wait_for_function("document.querySelector('video.ws-photo')?.readyState>=2")
    loc(".ws-photo").evaluate("e=>e.play()")
    page.wait_for_function("document.querySelector('video.ws-photo').currentTime>0")
    page.screenshot(path="tmp/chat-video.png", animations="disabled")
    loc(".sft").get_by_text("定位任务").click()
    expect(loc("#computer-export")).to_be_in_viewport()
    loc(".ws-file[title='素材检查报告.md']").click()
    loc(".ws-preview select").select_option("1")
    expect(loc(".ws-preview")).to_contain_text("第一版")
    page.keyboard.press("Escape")
    loc(".theme-trigger").click()
    page.screenshot(path="tmp/chat-results-light.png")
    loc(".theme-trigger").click()
    loc("[data-loop-composer]").fill("保留我的草稿")
    loc("#msg-4 .reply-prose p").evaluate("""p=>{
        const r=new Range(); r.setStart(p.firstChild,0);r.setEnd(p.firstChild,10);
        const s=window.getSelection();s.removeAllRanges();s.addRange(r)
    }""")
    page.screenshot(path="tmp/chat-selection.png", animations="disabled")
    loc(".selection-save").click()
    expect(loc('[aria-label="资料正文"]')).to_have_value("本周建议采用竖版素材")
    expect(loc(".computer-result.running")).to_have_count(1)
    expect(page.get_by_role("button", name="保存资料")).to_be_disabled()
    loc(".ref-accounts input").first.check()
    page.get_by_role("button", name="保存资料").click()
    expect(loc('[aria-label="资料正文"]')).to_have_count(0)
    page.keyboard.press("Escape")
    expect(loc(".memory-center")).to_have_count(0)
    expect(loc("[data-loop-composer]")).to_have_value("保留我的草稿")
    expect(loc(".computer-result.running")).to_have_count(1)
    page.screenshot(path="tmp/chat-results-dark.png")
    page.evaluate("window.askApproval()")
    dialog=loc(".computer-approval")
    expect(dialog).to_be_visible()
    assert "ffprobe" not in dialog.inner_text() and "Codex" not in dialog.inner_text()
    page.screenshot(path="tmp/chat-approval.png", animations="disabled")
    dialog.get_by_text("更多授权选项").click()
    expect(dialog.get_by_text("始终允许",exact=True)).to_be_visible()
    dialog.get_by_text("更多授权选项").click()
    dialog.locator("summary").click()
    expect(dialog.locator("pre")).to_contain_text("ffprobe")
    dialog.get_by_text("不允许", exact=True).click()
    page.wait_for_function("window.__mockApproved?.decision==='deny'")
    page.evaluate("window.askApproval(true)")
    expect(dialog.get_by_text("更多授权选项")).to_have_count(0)
    dialog.get_by_text("允许这一次", exact=True).click()
    page.wait_for_function("window.__mockApproved?.decision==='once'")
    page.set_viewport_size({"width":920,"height":710})
    loc(".ws-close").click()
    loc(".ws-toggle").click()
    loc(".ws-file[title='素材检查报告.md']").click()
    loc(".sft").get_by_text("定位消息").click()
    expect(loc(".workspace-panel")).to_have_count(0)
    expect(loc("#msg-3")).to_be_in_viewport()
    assert loc(".msgs").evaluate("e=>e.scrollWidth<=e.clientWidth+1")
    loc('.rail [title="今天"]').click()
    page.keyboard.press("Control+j")
    expect(loc(".chat-drawer")).to_be_visible()
    loc(".ws-toggle").click()
    expect(loc(".workspace-panel")).to_be_visible()
    loc(".ws-close").click()
    expect(loc("[data-loop-composer]")).to_have_value("保留我的草稿")
    page.keyboard.press("Escape")
    expect(loc(".chat-drawer")).to_have_count(0)
    page.set_viewport_size({"width":390,"height":844})
    page.goto(url.rstrip("/") + "/mobile.html?mock")
    page.wait_for_selector(".m-page")
    page.evaluate("""window.__mockEmit("loop://approval",{id:"mobile",kind:"computer",server:"Codex",tool:"computer",level:"exec",
      args:JSON.stringify({command:"ffprobe -show_streams in.mov",cwd:"D:/视频素材"})})""")
    expect(loc(".m-sheet")).to_contain_text("检查媒体文件")
    assert "ffprobe" not in loc(".m-sheet").inner_text()
    loc(".m-sheet").get_by_text("不允许",exact=True).click()
    page.wait_for_function("window.__mockApproved?.decision==='deny'")
    assert not errors, errors
    print("Conversation results, media, selection, versions, approvals and narrow layout passed.")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        page = browser.new_page(viewport={"width":1440,"height":900})
        try:
            run(page,sys.argv[1])
        except Exception:
            page.screenshot(path="tmp/chat-failed.png")
            raise
        finally:
            browser.close()
