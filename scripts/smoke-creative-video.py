"""Exercise the creative space in a browser. Uses a real clip and recognition output, mocked Tauri commands."""
import base64
import json
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

base, video, output = sys.argv[1:]
detail = json.loads(Path(output).read_text("utf-8-sig").splitlines()[-1])["result"]
detail.update(path="data:video/mp4;base64,"+base64.b64encode(Path(video).read_bytes()).decode(), marks=[], analysis="")
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="msedge")
    for theme, width in [("dark",1150),("light",690)]:
        page=browser.new_page(viewport={"width":width,"height":800})
        page.set_default_timeout(5000)
        page.add_init_script("localStorage.setItem('loop-theme','"+theme+"')")
        page.goto(base.rstrip("/")+"/?mock")
        page.locator(".rail").wait_for()
        page.evaluate("""d=>{
          const host=window.__TAURI_INTERNALS__, old=host.invoke;
          const job={id:1,idea:1,name:"视频剪辑教学.mp4",state:"done",progress:100,error:"",count:0,web:false};
          const q={ready:true,setup:"",jobs:[]};
          window.queue=q;
          window.populate=()=>q.jobs=[job,{...job,id:2,idea:2,state:"running",progress:35},
            {...job,id:3,idea:3,state:"failed",error:"原件已移动"},{...job,id:4,idea:4,state:"queued"}];
          host.invoke=async(cmd,args)=>{
            if(cmd==="creative_stage")window.imageCount=args.images.length;
            if(cmd!=="creative_video")return old(cmd,args);
            const a=args.request;
            if(a.action==="paste"){
              if(!a.text.includes("https://"))throw "未找到链接";
              window.auto=a.auto;
              q.jobs=[{...job,id:9,web:true,partial:true,link:"https://weixin.qq.com/sph/example",name:"视频号样例"}];
            }
            if(a.action==="phones")return [{serial:"first",model:"Phone A"},{serial:"second",model:"Phone B"}]
            if(a.action==="capture"&&a.serial==="second")q.jobs[0].capture={phase:"verify",limit:a.seconds};
            if(a.action==="confirmCapture")Object.assign(q.jobs[0].capture,{phase:"recording",elapsed:4,audible:true});
            if(a.action==="finishCapture")Object.assign(q.jobs[0],{capture:null,partial:false,state:"queued"});
            if(a.action==="detail" && a.id===9)return {post:"介绍新功能的公开文案",link:q.jobs[0].link,duration:0};
            if(a.action==="detail")return structuredClone(d);
            if(a.action==="mark")d.marks.push(a.mark);
            if(a.action==="unmark")d.marks.splice(a.index,1);
            if(a.action==="export")return "sample.mp4";
            if(a.action==="cancel")q.jobs.find(j=>j.id===a.id).state="cancelled";
            if(a.action==="retry")Object.assign(q.jobs.find(j=>j.id===a.id),{state:"queued",error:""});
            if(a.action==="analyze"){job.ai="done";d.analysis="开场明确了本次讲解的主题。"}
            job.count=d.marks.length;
            return structuredClone(q);
          };
        }""",detail)
        page.locator('.rail [title="创意"]').click()
        desk=page.locator("dialog.video-desk")
        def button(name):
            return desk.get_by_role("button",name=name,exact=True)
        page.locator(".idea-tools").get_by_text("视频分析").click()
        expect(desk).to_contain_text("一次可选多个视频")
        field=desk.get_by_label("视频链接或分享文字")
        field.fill("错误输入")
        button("收录并识别").click()
        expect(desk).to_contain_text("未找到链接")
        expect(field).to_have_value("错误输入")
        field.fill("分享 https://weixin.qq.com/sph/example")
        auto=desk.get_by_role("checkbox")
        expect(auto).not_to_be_checked()
        auto.check()
        page.once("dialog",lambda d:d.dismiss())
        button("收录并识别").click()
        expect(field).to_have_value("分享 https://weixin.qq.com/sph/example")
        page.once("dialog",lambda d:d.accept())
        button("收录并识别").click()
        expect(auto).not_to_be_checked()
        assert page.evaluate("window.auto===true")
        expect(desk).to_contain_text("仅文案")
        expect(field).to_have_value("")
        assert desk.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
        page.screenshot(path="tmp/paste-"+theme+".png")
        button("从手机识别").click()
        expect(desk).to_contain_text("介绍新功能")
        expect(button("逐字稿")).to_have_count(0)
        expect(button("关联本地视频")).to_be_visible()
        expect(button("开始录制")).to_be_disabled()
        desk.get_by_label("录制手机").select_option("second")
        desk.get_by_label("录制时限").fill("2")
        expect(button("开始录制")).to_be_disabled()
        desk.get_by_label("录制时限").fill("90")
        expect(button("开始录制")).to_be_enabled()
        page.screenshot(path="tmp/phone-"+theme+".png")
        page.once("dialog",lambda d:d.dismiss())
        button("开始录制").click()
        expect(button("开始录制")).to_be_enabled()
        page.once("dialog",lambda d:d.accept())
        button("开始录制").click()
        expect(desk).to_contain_text("尚未录制")
        expect(button("结束并识别")).to_have_count(0)
        button("确认是原帖，开始录制").click()
        expect(desk).to_contain_text("已收到声音")
        button("返回队列").click()
        expect(desk).to_contain_text("4 / 90 秒")
        expect(button("查看录制")).to_be_visible()
        button("关闭视频分析").click()
        expect(desk).to_contain_text("请先结束或放弃录制")
        button("结束并识别").click()
        expect(desk).to_contain_text("排队中")
        page.evaluate("queue.jobs=[]")
        button("关闭视频分析").click()
        page.locator(".idea-pick").nth(0).click()
        page.locator(".idea-pick").nth(1).click()
        page.get_by_role("button",name="分析视频",exact=True).click()
        expect(desk).to_contain_text("识别已收录链接 · 2")
        button("关闭视频分析").click()
        page.evaluate("populate()")
        page.locator(".idea-tools").get_by_text("视频分析").click()
        expect(desk).to_contain_text("原件已移动")
        expect(desk).to_contain_text("35%")
        button("取消").last.click()
        expect(desk).to_contain_text("已取消")
        button("重试").first.click()
        expect(desk).not_to_contain_text("原件已移动")
        button("查看结果").click()
        page.wait_for_function('document.querySelector(".video-player")?.readyState>=1')
        search=desk.get_by_label("搜索识别内容")
        button("结构").click()
        expect(desk).to_contain_text("平均镜头")
        expect(desk).to_contain_text("开场")
        button("逐字稿").click()
        search.fill("无结果测试")
        expect(desk).to_contain_text("没有匹配的文字")
        search.fill("电脑")
        cue=desk.locator(".video-cue")
        expect(cue).to_have_count(1)
        cue.hover()
        cue.click()
        page.wait_for_function('document.querySelector(".video-player").currentTime>=4.5')
        expect(desk.get_by_label("片段开始")).to_have_value(str(detail["cues"][1]["start"]))
        desk.get_by_label("片段备注").fill("用操作步骤引出方法")
        button("保存标记").click()
        expect(desk).to_contain_text("标记已保存")
        assert desk.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
        expect(button("引用到对话")).to_be_in_viewport()
        page.screenshot(path="tmp/video-"+theme+".png")
        button("画面文字").click()
        expect(desk).to_contain_text("LOOP VIDEO")
        page.once("dialog",lambda d:d.accept())
        button("AI 分析").click()
        expect(desk).to_contain_text("开场明确")
        button("返回队列").click()
        button("查看结果").click()
        expect(desk).to_contain_text("用操作步骤")
        button("导出片段").click()
        expect(desk).to_contain_text("已导出到 sample.mp4")
        button("引用到对话").click()
        expect(page.locator(".topic-context")).to_contain_text("电脑")
        assert page.evaluate("window.imageCount")==3
        page.close()
        print(theme,"video and queue checks passed")
    browser.close()
