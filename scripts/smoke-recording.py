"""Exercise LOOP's recorder with local synthetic inputs. No real devices or desktop access."""
import os
import sys
import tempfile
import struct
import json
import subprocess
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright, expect

url = sys.argv[1].rstrip("/")
assert urlparse(url).hostname in ("localhost", "127.0.0.1")
output = os.getenv("LOOP_UX_SCREENSHOTS")

sources = r"""
window.makePicture = (color, w=640, h=360)=>{
  const c=document.createElement("canvas");c.width=w;c.height=h;
  const ctx=c.getContext("2d");
  let i=0;
  const tick=()=>{
    ctx.fillStyle=color;ctx.fillRect(0,0,w,h);
    ctx.fillStyle="#ffffff";ctx.fillRect(0,0,40,h);
    ctx.fillText("LOOP "+i++,w/2,h/2);
  };
  tick();setInterval(tick,33);return c.captureStream(30);
};
// Exercise the real DeviceStream parser and WebCodecs decoder with a generated H.264 camera.
const Actual=window.WebSocket;
window.WebSocket=class extends Actual {
  constructor(url,...args){
    if(!url.includes("127.0.0.1:62021")) return new Actual(url,...args);
    const ws={readyState:1,send(){},close(){this.readyState=3;this.cleanup?.()}};
    setTimeout(async()=>{
      ws.onopen?.();
      if (url.includes("/mic/")) {
        let phase=0;
        const t=setInterval(()=>{
          const pcm=Int16Array.from({length:1920},()=>Math.round(3500*Math.sin(phase++*.025)));
          ws.onmessage({data:pcm.buffer});
        },20);
        ws.cleanup=()=>clearInterval(t);
        return;
      }
      function packet(flag,pts,bytes){
        const data=new Uint8Array(9+bytes.length);
        data[0]=flag;
        new DataView(data.buffer).setBigUint64(1,BigInt(pts));
        data.set(bytes,9);
        ws.onmessage?.({data:data.buffer});
      }
      const c=document.createElement("canvas");c.width=320;c.height=180;
      if(window.testAngle!==undefined){
        if(url.includes("/video/")){c.width=180;c.height=320}
        else{
          window.sendAngle=degrees=>ws.onmessage?.({data:JSON.stringify({type:"orientation",degrees})});
          sendAngle(testAngle);
        }
      }
      const encoder=new VideoEncoder({
        output(chunk){
          const bytes=new Uint8Array(chunk.byteLength);
          chunk.copyTo(bytes);
          if(chunk.type==="key"){
            const index=bytes.findIndex((v,i)=>v===1&&bytes[i-1]===0&&bytes[i-2]===0&&(bytes[i+1]&31)===5);
            packet(1,0,bytes.slice(0,index-2));
          }
          packet(chunk.type==="key"?2:0,chunk.timestamp,bytes);
        },error:e=>{throw e}
      });
      encoder.configure({codec:"avc1.42001f",width:c.width,height:c.height,avc:{format:"annexb"},latencyMode:"realtime",hardwareAcceleration:"prefer-software"});
      let n=0;
      const t=setInterval(()=>{
        const ctx=c.getContext("2d");
        ctx.fillStyle=url.includes("/video/")?"#eecc11":url.includes("172.25.58.4")?"#cc1144":"#11cc44";ctx.fillRect(0,0,c.width,c.height);
        if(window.testAngle!==undefined&&!url.includes("/video/")){
          ctx.fillStyle="#fff";ctx.fillRect(0,0,32,c.height);
        }
        const f=new VideoFrame(c,{timestamp:n*40000});
        encoder.encode(f,{keyFrame:n++%25===0});
        f.close();
      },40);
      ws.cleanup=()=>{clearInterval(t);encoder.close()};
    },0);
    return ws;
  }
};
window.audioTracks=[];
window.sound=()=>{
  const ac=new AudioContext();
  const g=ac.createGain();g.gain.value=.1;
  const out=ac.createMediaStreamDestination(), osc=ac.createOscillator();
  osc.connect(g).connect(out);osc.start();ac.resume();
  audioTracks.push(out.stream.getAudioTracks()[0]);
  return out.stream;
};
navigator.mediaDevices.getUserMedia=async()=>sound();
navigator.mediaDevices.getDisplayMedia=async({audio})=>{
  if(window.deny)throw new DOMException("cancel","NotAllowedError");
  if(window.waitForPicker) await new Promise(resolve=>window.resumePicker=resolve);
  const stream=makePicture(window.tint||"#114488");
  if(audio)stream.addTrack(sound().getAudioTracks()[0]);
  window.screenTrack=stream.getVideoTracks()[0];return stream;
};
"""

def exercise(browser, folder):
    p=browser.new_page(viewport={"width":1280,"height":800})
    errors=[]
    p.on("pageerror",lambda e:errors.append(str(e)))
    p.set_default_timeout(9000)
    p.add_init_script(sources)
    p.add_init_script("localStorage.setItem('loop.phone-display','embedded')")
    p.goto(url+"/?mock&frame=windows&ws=62021:synthetic")
    def click(text):
        matches=p.locator("button:visible").filter(has_text=text)
        matches.first.click()
    def button(text):
        return p.get_by_role("button",name=text,exact=True)
    def label(text):
        return p.get_by_label(text,exact=True)
    def shot(name):
        if output:
            p.screenshot(path=Path(output)/("rec-"+name+".png"),animations="disabled")
    def capture(name, action, width=1280, height=720):
        if action=="导出本段": click("段落操作")
        with p.expect_download(timeout=25000) as info:
            click(action)
            if action=="导出成片":
                p.get_by_role("dialog", name="导出设置").get_by_text("开始导出", exact=True).click()
        file=folder/(name+Path(info.value.suggested_filename).suffix)
        info.value.save_as(file)
        report=json.loads(subprocess.check_output(["ffprobe","-v","error","-show_streams","-show_format","-of","json",file]))
        streams={s['codec_type']:s for s in report['streams']}
        assert 'audio' in streams and streams["video"]["width"]==width and streams["video"]["height"]==height, report
        print(name,streams["video"]["codec_name"],streams["audio"]["codec_name"],report["format"].get("duration"))
        def frame(t):
            return subprocess.check_output(["ffmpeg","-v","error","-ss",str(t),"-i",file,"-frames:v","1","-f","rawvideo","-pix_fmt","rgb24","-"])
        def pixel(data,x,y):
            i=(width*y+x)*3
            return tuple(data[i:i+3])
        if name in ("phone-frame","custom-output"):
            first=frame(.32)
            last=frame(float(report["format"]["duration"])-.3)
            if name=="phone-frame":
                assert pixel(first,20,640)[0]<80 and pixel(first,360,640)[0]>175
                assert pixel(first,10,640)[2]>90 and pixel(last,20,640)[0]>175
            else:
                assert pixel(first,720,400)[0]>175 and pixel(last,720,400)[0]<60
                # Bevel, black bezel, then the uninterrupted screen.
                assert max(pixel(first,x,400)[0] for x in range(568,575))>100
                assert min(pixel(first,x,400)[0] for x in range(575,581))<60
                assert pixel(first,592,400)[0]>180
        if name in ("movie","segment"):
            image=frame(.75)
            # Cropping must remove the white edge. The drawn box belongs to scene 1 only.
            assert pixel(image,20,300)[0]<50
            assert max(pixel(image,450,y)[0] for y in range(140,148))>170
            if name=="movie":
                assert pixel(frame(float(report["format"]["duration"])-.35),450,144)[0]<60
        if name=="camera":
            image=frame(.45)
            assert pixel(image,1000,600)[1]>140 and pixel(image,500,300)[2]>90
        if name in ("director","revised","selected"):
            # Watching different feeds must not create cuts or composite monitors.
            for t in [.27, float(report["format"]["duration"])-.27]:
                im=frame(t)
                for x in (125,480,950,1190):
                    for y in (50,340,640):
                        r,g,b=pixel(im,x,y)
                        if name=="selected":
                            assert g>150 and r<50 and b<100, (x,y,r,g,b)
                        elif name=="revised" and t>.45:
                            assert r>130 and b<100, (x,y,r,g,b)
                        else:
                            assert b>95 and r<60 and g<110, (x,y,r,g,b)
        if name in ("orientation","canvas"):
            first=frame(.29)
            last=frame(float(report["format"]["duration"])-.29)
            if name=="orientation":
                assert pixel(first,640,680)[0]>195 and pixel(first,640,32)[0]<60
                assert pixel(last,640,680)[0]<60 and pixel(last,640,32)[0]>195
            else:
                for im in (first,last):
                    assert pixel(im,310,360)[2]>100 and max(pixel(im,310,55))<35
                    assert pixel(im,1088,360)[0]>160
                assert pixel(first,550,360)[1]<120 and pixel(last,550,360)[1]>145
        if name=="drop-live":
            assert pixel(frame(.3),640,360)[2]>100
            assert pixel(frame(float(report["format"]["duration"])-.28),640,360)[0]>160
        if name=="clean":
            assert max(pixel(frame_at,450,y)[0] for frame_at in [frame(.75)] for y in range(140,148))<50
        if name=="pip":
            mid=frame(.52)
            assert pixel(mid,220,300)[2]>100
            assert pixel(mid,1060,565)[1]>140
            assert pixel(mid,120,550)[2]>100
            assert max(pixel(mid,x,36)[0] for x in range(300,900,3))<50
        samples=subprocess.check_output(["ffmpeg","-v","error","-i",file,"-f","s16le","-ac","1","-"])
        assert max(abs(n) for n, in struct.iter_unpack("<h",samples))>100
        return file

    try:
        click("录制")
        expect(button("开始录制")).to_be_disabled()
        for width,height in [(1440,2160),(3440,1440),(3840,2160),(1280,800)]:
            p.set_viewport_size(dict(width=width,height=height))
            view=p.locator(".rec-view").bounding_box()
            controls=p.locator(".rec-controls").bounding_box()
            assert 10 <= controls["y"]-view["y"]-view["height"] <= 28, (view,controls)
            assert abs(view["width"]/view["height"]-16/9)<.01 and controls["y"]+controls["height"]<=height
        shot("empty")
        p.locator(".rec-pick button").last.hover()
        shot("hover")
        click("导播模式")
        expect(p.locator(".rec-invite")).to_contain_text("勾选")
        expect(button("左右并排")).to_have_count(0)
        click("画中画")
        p.locator(".dock-trigger").click()
        p.locator(".dock .ph").first.click()
        expect(p.locator(".pip.embedded")).to_be_visible()
        assert p.locator(".main").evaluate("e=>e.scrollWidth===e.clientWidth")
        shot("embedded")
        p.locator(".pip .pip-close").click()
        if p.locator(".dock").count():
            p.locator(".dock-trigger").click()
        label("项目名称").fill("测试课程")
        label("成片清晰度").select_option("720")
        click("导入大纲")
        label("分段大纲").fill("开场介绍\n产品演示")
        click("添加 2 段")
        label("本段提词").fill("开场介绍\n"+"演示录制中的长文本。"*35)
        p.evaluate("window.deny=true")
        click("选择屏幕或窗口")
        expect(p.locator(".rec-feedback")).to_contain_text("已取消")
        p.evaluate("window.deny=false")
        p.locator(".rec-feedback button").click()
        label("共享时请求系统声音").check()
        p.evaluate("window.waitForPicker=true")
        click("框选区域")
        expect(p.locator(".rec-empty")).to_contain_text("第 1 步")
        shot("loading")
        p.evaluate("window.waitForPicker=false; window.resumePicker()")
        expect(button("应用选区")).to_be_disabled()
        p.keyboard.press("Escape")
        expect(button("开始录制")).to_be_disabled()
        assert p.evaluate("screenTrack.readyState==='ended'")
        click("框选区域")
        surface=p.locator(".rec-surface").bounding_box()
        def drag(x,y,dx,dy):
            p.mouse.move(x,y)
            p.mouse.down()
            p.mouse.move(x+dx,y+dy,steps=8)
            p.mouse.up()
        sx,sy,sw,sh=[surface[k] for k in ("x","y","width","height")]
        drag(sx+sw*.8,sy+sh*.75,-sw*.6,-sh*.6)
        assert abs(int(label("宽").input_value())-384)<2
        handle=p.locator('[data-handle="se"]').bounding_box()
        drag(handle["x"]+7,handle["y"]+7,sw*.1,sh*.1)
        assert abs(int(label("宽").input_value())-448)<2
        drag(sx+sw*.5,sy+sh*.5,-sw*.05,0)
        assert abs(int(label("左").input_value())-96)<2
        shot("region")
        label("左").fill("80")
        label("上").fill("0")
        label("宽").fill("480")
        label("高").fill("270")
        click("应用选区")
        expect(p.locator(".rec-inputs")).to_contain_text("480 × 270")
        click("框选区域")
        expect(label("宽")).to_have_value("480")
        click("重新框选")
        p.locator(".rec-crop").get_by_text("取消").click()
        expect(p.locator(".rec-inputs")).to_contain_text("480 × 270")
        p.locator(".rec-source").filter(has_text="电脑麦克风").click()
        label("电脑麦克风音量").fill("60")
        box=p.locator(".rec-view canvas").bounding_box()
        surface=p.locator(".rec-monitor").bounding_box()
        assert min(box["x"]-surface["x"],box["y"]-surface["y"])>=15
        expect(p.locator(".rec-view[data-safe]")).to_have_count(1)
        click("安全区")
        expect(p.locator(".rec-view[data-safe]")).to_have_count(0)
        click("安全区")
        def red():
            return p.locator(".rec-view canvas").evaluate('e=>e.getContext("2d").getImageData(640,360,1,1).data[0]')
        button("激光笔").click()
        p.mouse.move(box["x"]+box["width"]*.5,box["y"]+box["height"]*.5)
        p.mouse.down()
        p.wait_for_timeout(150)
        assert red()>160
        p.mouse.up()
        p.wait_for_timeout(210)
        assert red()<50
        button("画笔").click()
        drag(box["x"]+box["width"]*.3,box["y"]+box["height"]*.5,box["width"]*.4,0)
        p.wait_for_timeout(120)
        assert red()>160
        click("清空画面")
        p.wait_for_timeout(120)
        assert red()<50
        label("开始倒计时").select_option("3")
        click("开始录制")
        p.get_by_text("取消倒计时").click()
        expect(button("开始录制")).to_be_enabled()
        label("开始倒计时").select_option("0")
        click("开始录制")
        expect(button("暂停")).to_be_visible()
        p.locator(".rail").get_by_text("今天",exact=False).first.click()
        expect(button("暂停")).to_be_visible()
        button("方框").click()
        box=p.locator(".rec-view canvas").bounding_box()
        p.mouse.move(box["x"]+box["width"]*.2,box["y"]+box["height"]*.2)
        p.mouse.down()
        p.mouse.move(box["x"]+box["width"]*.7,box["y"]+box["height"]*.7,steps=8)
        p.mouse.up()
        p.keyboard.press("Alt+m")
        expect(p.locator(".rec-controls")).to_contain_text("打点 1")
        click("撤销打点")
        p.keyboard.press("Alt+m")
        button("激光笔").click()
        p.mouse.click(box["x"]+box["width"]*.5,box["y"]+box["height"]*.5)
        p.wait_for_timeout(900)
        assert label("本段提词").evaluate("e=>e.scrollTop")==0
        button("滚动").click()
        p.wait_for_timeout(900)
        assert label("本段提词").evaluate("e=>e.scrollTop")>0
        button("停滚").click()
        shot("live")
        click("暂停")
        expect(button("继续录制")).to_be_enabled()
        expect(p.locator(".rec-timeline")).to_contain_text("1 段已录")
        first=p.locator(".rec-segment").first.inner_text()
        click("继续录制")
        expect(label("段落标题")).to_have_value("产品演示")
        p.wait_for_timeout(1150)
        click("暂停")
        expect(p.locator(".has-take")).to_have_count(2)
        shot("paused")
        def scrub(idx,ratio):
            b=p.locator(".rec-segment").nth(idx).bounding_box()
            drag(b["x"]+b["width"]*(.2 if ratio>.4 else .8),b["y"]+18,b["width"]*(ratio-(.2 if ratio>.4 else .8)),0)
        p.locator(".rec-segment").first.click()
        expect(button("暂停回看")).to_be_visible()
        assert p.locator(".rec-head").evaluate("e=>parseFloat(e.style.left)>45")
        p.locator(".rec-segment").nth(1).click()
        expect(label("段落标题")).to_have_value("产品演示")
        expect(button("暂停回看")).to_be_visible()
        click("暂停回看")
        scrub(0,.35)
        expect(button("返回录制")).to_be_enabled()
        assert abs(p.locator(".rec-head").evaluate("e=>parseFloat(e.style.left)")-35)<1
        expect(p.locator(".rec-loading")).to_have_count(0)
        shot("review")
        p.locator('[aria-label^="删除标记"]').click()
        p.locator('[aria-label^="删除激光笔"]').click()
        expect(p.locator(".rec-rail i")).to_have_count(0)
        expect(p.locator(".rec-events")).not_to_contain_text("激光笔")
        click("清空本段")
        expect(p.locator(".rec-events")).not_to_contain_text("方框")
        capture("clean","导出本段")
        click("撤销删除")
        expect(p.locator(".rec-events")).to_contain_text("方框")
        click("设为起点")
        expect(button("应用裁剪")).to_be_enabled()
        expect(p.locator(".rec-feedback[role=alert]")).to_have_count(0)
        click("从这里重录")
        p.wait_for_timeout(550)
        click("暂停")
        expect(button("恢复上一版")).to_be_enabled()
        click("恢复上一版")
        assert p.locator(".rec-segment").first.inner_text()==first
        click("重录本段")
        p.wait_for_timeout(650)
        click("结束录制")
        expect(button("恢复上一版")).to_be_enabled()
        click("恢复上一版")
        assert p.locator(".rec-segment").first.inner_text()==first
        click("段落操作")
        click("后移")
        click("段落操作")
        click("前移")
        scrub(0,.25)
        label("裁剪起点").fill("0.2")
        click("应用裁剪")
        p.locator(".rec-segment").first.click()
        expect(button("暂停回看")).to_be_visible()
        expect(button("暂停回看")).to_have_count(0)
        click("恢复上一版")
        click("返回录制")
        p.locator(".theme-trigger").click()
        p.locator(".rail-resize").click()
        p.set_viewport_size({"width":900,"height":800})
        shot("light")
        assert p.locator(".main").evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        p.reload()
        p.locator('.rail [title="录制"]').click()
        expect(label("项目名称")).to_have_value("测试课程")
        expect(p.locator(".has-take")).to_have_count(2)
        p.set_viewport_size({"width":1440,"height":900})
        capture("segment","导出本段")
        capture("movie","导出成片")
        click("选择屏幕或窗口")
        click("录制下一段")
        p.wait_for_timeout(550)
        p.evaluate('screenTrack.stop(); screenTrack.dispatchEvent(new Event("ended"))')
        expect(p.locator(".rec-feedback")).to_contain_text("断开")
        expect(p.locator(".has-take")).to_have_count(3)
        expect(button("继续录制")).to_be_disabled()
        shot("disconnected")
        label("切换项目").select_option("new")
        label("成片清晰度").select_option("720")
        click("选择屏幕或窗口")
        p.locator(".rec-source").filter(has_text="摄像头").click()
        click("画中画")
        click("窗口样式")
        expect(button("镜像")).to_be_enabled()
        click("完成")
        p.locator(".rec-source").filter(has_text="手机麦克风").click()
        expect(label("手机麦克风音量")).to_be_visible()
        click("开始录制")
        p.wait_for_timeout(1000)
        shot("camera")
        click("结束录制")
        expect(button("导出成片")).to_be_enabled()
        capture("camera","导出成片")
        scrub(0,.1)
        label("选择主画面").select_option("camera:A")
        p.wait_for_timeout(450)
        shot("mix")
        assert p.locator(".rec-view canvas").evaluate('e=>e.getContext("2d").getImageData(960,360,1,1).data[1]>140')
        click("返回录制")
        p.locator('.rail [title="今天"]').click()
        p.locator('.rail [title="录制"]').click()
        expect(p.locator(".has-take")).to_have_count(1)
        scrub(0,.32)
        click("从这里重录")
        expect(button("开始重录")).to_be_disabled()
        expect(p.locator(".rec-feedback")).to_contain_text("00:00.3")
        click("取消重录")
        p.locator(".addsp").click()
        button("移除录制").click()
        click("确认移除")
        card=p.locator('[data-space="recording"]')
        card.get_by_text("添加空间",exact=True).click()
        card.get_by_text("打开",exact=True).click()
        expect(p.locator(".has-take")).to_have_count(1)
        label("切换项目").select_option("new")
        label("成片清晰度").select_option("720")
        click("选择屏幕或窗口")
        camera=p.locator(".rec-source").filter(has_text="摄像头")
        camera.click()
        click("画中画")
        expect(button("窗口样式")).to_be_enabled()
        click("窗口样式")
        label("窗口形状").select_option(label="圆形")
        label("窗口大小").fill("24")
        click("左上")
        click("完成")
        label("录制手机").select_option("B")
        label("镜头方向").select_option("back")
        camera.click()
        expect(p.locator(".rec-attached")).to_have_count(2)
        p.locator(".rec-source").filter(has_text="手机麦克风").click()
        expect(button("开始录制")).to_be_enabled()
        shot("multi")
        click("窗口样式")
        label("调整哪个窗口").select_option("camera:A")
        expect(label("窗口形状")).to_have_value("圆形")
        label("调整哪个窗口").select_option("camera:B")
        expect(label("窗口形状")).to_have_value("原比例")
        shot("styles")
        click("完成")
        click("导播模式")
        expect(p.locator(".rec-monitors canvas")).to_have_count(2)
        def sample(x,y):
            return p.locator(".rec-view canvas").evaluate('(e,p)=>Array.from(e.getContext("2d").getImageData(...p,1,1).data)',[x,y])
        def tile(name):
            return button("监看"+name)
        def select_source(name):
            return label("录制"+name)
        front,back,phone,desktop="树语 · 前摄","小鹿 · 后摄","树语 · 投屏","电脑屏幕"
        p.wait_for_timeout(250)
        assert sample(1150,120)[2]>100
        for n,channel in [(front,1),(back,0)]:
            assert tile(n).locator("canvas").evaluate("(e,i)=>e.getContext('2d').getImageData(160,90,1,1).data[i]>145",channel)
        select_source(back).uncheck()
        for n in (front,desktop):select_source(n).uncheck()
        expect(button("开始录制")).to_be_disabled()
        for n in (front,desktop,back):select_source(n).check()
        click("开始录制")
        p.wait_for_timeout(550)
        tile(front).click()
        expect(label("选择主画面")).to_have_value("camera:A")
        expect(select_source(front)).to_be_disabled()
        p.wait_for_timeout(400)
        assert sample(1200,100)[1]>135
        p.keyboard.press("3")
        expect(label("选择主画面")).to_have_value("camera:B")
        p.wait_for_timeout(400)
        assert sample(1200,110)[0]>135
        shot("director")
        p.wait_for_timeout(350)
        click("结束录制")
        expect(button("导出成片")).to_be_enabled()
        capture("director","导出成片")
        scrub(0,.35)
        expect(p.locator(".rec-cue")).to_have_count(0)
        label("选择主画面").select_option("camera:B")
        expect(p.locator(".rec-cue")).to_have_count(1)
        expect(p.locator(".rec-cue")).to_contain_text("小鹿")
        capture("revised","导出本段")
        # Desktop plus the front camera and screencast of a single phone.
        label("切换项目").select_option("new")
        label("成片清晰度").select_option("720")
        click("导播模式")
        click("选择屏幕或窗口")
        camera.click()
        expect(p.locator(".rec-monitors canvas")).to_have_count(1)
        p.locator(".rec-source").filter(has_text="手机投屏").click()
        expect(p.locator(".rec-monitors canvas")).to_have_count(2)
        p.locator(".rec-source").filter(has_text="手机麦克风").click()
        select_source(phone).uncheck()
        tile(phone).click()
        expect(label("选择主画面")).to_have_value("phone:A")
        expect(select_source(phone)).not_to_be_checked()
        expect(select_source(desktop)).to_be_checked()
        expect(select_source(front)).to_be_checked()
        p.wait_for_timeout(250)
        assert sample(480,360)[0]>150
        shot("same-phone")
        label("手机麦克风音量").fill("65")
        def fold():
            before=p.locator(".rec-center").bounding_box()
            button("收起录制来源").click()
            expect(p.locator(".rec-inputs")).not_to_be_visible()
            after=p.locator(".rec-center").bounding_box()
            assert after["width"]>before["width"]+195,(before,after)
            assert abs(after["x"]-p.locator(".rec-timeline").bounding_box()["x"])<1
            expect(select_source(phone)).not_to_be_checked()
            expect(select_source(front)).to_be_checked()
            expect(label("选择主画面")).to_have_value("phone:A")
        def expand():
            button("展开录制来源").click()
            expect(p.locator(".rec-inputs")).to_be_visible()
            expect(label("手机麦克风音量")).to_have_value("65")
        fold()
        shot("director-folded")
        for width,height in [(900,800),(1440,2160),(3440,1440),(3840,2160),(1440,900)]:
            p.set_viewport_size(dict(width=width,height=height))
            main=p.locator(".rec-view canvas").bounding_box()
            for n in (desktop,front):
                b=tile(n).bounding_box()
                assert b["x"]>=main["x"]+main["width"] and b["y"]+b["height"]<=height,(main,b)
            assert p.locator(".main").evaluate("e=>e.scrollWidth<=e.clientWidth+1")
            expect(select_source(phone)).not_to_be_checked()
            if width==900:
                shot("narrow-director")
                expand()
                fold()
                p.locator(".rec-expand-script").click()
                expect(label("本段提词")).to_be_visible()
                p.locator(".rec-tabs").get_by_text("录制来源",exact=True).click()
                fold()
        click("开始录制")
        p.wait_for_timeout(290)
        expand()
        fold()
        tile(front).click()
        p.wait_for_timeout(530)
        click("暂停")
        click("分轨素材")
        entries=p.locator(".rec-files-list button")
        expect(entries).to_have_count(3)
        expect(entries.filter(has_text="投屏")).to_have_count(0)
        expect(entries.filter(has_text="前摄")).to_have_count(1)
        expect(entries.filter(has_text="电脑屏幕")).to_have_count(1)
        # Verify the stored blobs, not only the visible export list.
        stored=p.evaluate("""async()=>new Promise(resolve=>{
          const r=indexedDB.open('loop.recording');
          r.onsuccess=()=>{const db=r.result;
            const project=db.transaction('projects').objectStore('projects').get(localStorage.getItem('loop.recording.current'));
            project.onsuccess=()=>{
              const id=project.result.scenes[0].take.clips[0].id;
              const m=db.transaction('media').objectStore('media').get(id);
              m.onsuccess=()=>{resolve(Object.keys(m.result));db.close()}
            }
          }
        })""")
        assert sorted(stored)==["camera:A","desktop","mobile"],stored
        shot("chosen")
        p.locator(".rec-files").get_by_text("关闭").click()
        capture("director","导出本段")
        select_source(desktop).uncheck()
        tile(desktop).click()
        expect(select_source(desktop)).not_to_be_checked()
        click("继续录制")
        p.wait_for_timeout(340)
        p.evaluate('screenTrack.stop(); screenTrack.dispatchEvent(new Event("ended"))')
        expect(p.locator(".rec-feedback")).to_contain_text("其他来源不受影响")
        p.wait_for_timeout(620)
        expect(button("暂停")).to_be_visible()
        click("暂停")
        capture("selected","导出本段")
        expand()
        click("分轨素材")
        expect(entries).to_have_count(2)
        expect(entries.filter(has_text="电脑屏幕")).to_have_count(0)
        p.locator(".rec-files").get_by_text("关闭").click()
        label("切换项目").select_option("new")
        label("成片清晰度").select_option("720")
        click("选择屏幕或窗口")
        camera.click()
        p.locator(".rec-source").filter(has_text="手机投屏").click()
        p.locator(".rec-source").filter(has_text="手机麦克风").click()
        click("画中画")
        expect(p.locator(".rec-monitors")).to_have_count(0)
        click("窗口样式")
        label("调整哪个窗口").select_option("phone:A")
        label("作为画中画加入成片").uncheck()
        label("调整哪个窗口").select_option("camera:A")
        expect(label("作为画中画加入成片")).to_be_checked()
        shot("placements")
        click("完成")
        click("开始录制")
        p.wait_for_timeout(1100)
        button("收起录制来源").click()
        shot("pip")
        click("结束录制")
        expect(button("导出成片")).to_be_enabled()
        capture("pip","导出成片")
        for idx,caption in enumerate(["电脑屏幕","前摄","投屏","麦克风"]):
            if not idx: click("分轨素材")
            entries=p.locator(".rec-files-list button")
            expect(entries).to_have_count(4)
            if not idx: shot("tracks")
            with p.expect_download(timeout=9000) as info:
                entries.filter(has_text=caption).click()
            output_file=folder/("raw"+str(idx)+Path(info.value.suggested_filename).suffix)
            info.value.save_as(output_file)
            data=json.loads(subprocess.check_output(["ffprobe","-v","error","-show_streams","-of","json",output_file]))
            assert len(data["streams"])==1
            track=data["streams"][0]
            if idx==3:
                assert track["codec_type"]=="audio"
                samples=subprocess.check_output(["ffmpeg","-v","error","-i",output_file,"-f","s16le","-ac","1","-"])
                assert max(abs(v) for v, in struct.iter_unpack("<h",samples))>100
            else:
                assert track["width"]==[640,320,320][idx]
                rgb=subprocess.check_output(["ffmpeg","-v","error","-i",output_file,"-frames:v","1","-vf","crop=2:2:100:100","-pix_fmt","rgb24","-f","rawvideo","-"])
                assert sum(abs(v-w) for v,w in zip(rgb[:3],[(17,68,136),(17,204,68),(238,204,17)][idx]))<50, list(rgb)
            print("raw",caption,track['codec_name'])
        p.locator(".rec-files").get_by_text("关闭").click()
        p.reload()
        p.locator('.rail [title="录制"]').click()
        expect(button("展开录制来源")).to_be_visible()
        scrub(0,.45)
        expect(button("返回录制")).to_be_enabled()
        p.wait_for_timeout(300)
        assert p.locator(".rec-view canvas").evaluate('e=>e.getContext("2d").getImageData(1060,565,1,1).data[1]>140')
        p.set_viewport_size({"width":900,"height":800})
        shot("narrow-review")
        assert p.locator(".main").evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        click("窗口样式")
        label("调整哪个窗口").select_option("camera:A")
        label("作为画中画加入成片").uncheck()
        label("调整哪个窗口").select_option("phone:A")
        label("作为画中画加入成片").check()
        click("完成")
        p.wait_for_timeout(150)
        assert sample(1060,565)[0]>165
        assert sample(540,465)[0]<60
        p.locator(".rec-segment").first.press("Home")
        expect(p.locator(".rec-head")).to_have_css("left","0px")
        p.locator(".rec-segment").first.press("ArrowRight")
        assert p.locator(".rec-head").evaluate("e=>parseFloat(e.style.left)>1")
        click("继续播放")
        click("从这里重录")
        expect(button("开始重录")).to_be_disabled()
        click("取消重录")
        expect(button("录制新段")).to_be_visible()
        scrub(0,.55)
        click("窗口样式")
        label("调整哪个窗口").select_option("phone:A")
        click("旋转 0°")
        click("完成")
        p.wait_for_timeout(310)
        assert sample(300,120)[2]>100 and sample(1100,120)[2]>100
        shot("portrait")
        click("返回录制")
        button("展开录制来源").click()
        p.locator(".rec-tabs").get_by_text("提词器",exact=True).click()
        expect(label("本段提词")).to_be_visible()
        shot("script-tab")
        # Deletion is bound to the row, even during playback of another row.
        def media_count():
            return p.evaluate("""async()=>new Promise(resolve=>{
              const r=indexedDB.open('loop.recording');
              r.onsuccess=()=>{const db=r.result;const c=db.transaction('media').objectStore('media').count();c.onsuccess=()=>{resolve(c.result); db.close()}}
            })""")
        dialog=p.get_by_role("dialog")
        def confirm_delete():
            dialog.get_by_text("确认删除",exact=True).click()
            expect(dialog).to_have_count(0)
        before=media_count()
        click("回看")
        expect(button("暂停回看")).to_be_visible()
        p.locator(".rec-remove").click()
        expect(dialog).to_contain_text("删除第 1 段")
        expect(dialog.get_by_text("确认删除")).to_be_enabled()
        shot("delete")
        dialog.get_by_text("取消",exact=True).click()
        expect(p.locator(".has-take")).to_have_count(1)
        expect(p.locator(".rec-head")).to_have_count(1)
        assert media_count()==before
        p.locator(".rec-segment").first.press("Delete")
        confirm_delete()
        expect(p.locator(".has-take")).to_have_count(0)
        expect(button("导出成片")).to_be_disabled()
        expect(p.locator(".rec-segment")).to_have_count(1)
        expect(p.locator(".rec-segment")).to_contain_text("待录制")
        assert media_count()==before-1
        p.reload()
        p.locator('.rail [title="录制"]').click()
        expect(p.locator(".has-take")).to_have_count(0)
        label("切换项目").select_option(label("切换项目").locator("option").filter(has_text="测试课程").first.get_attribute("value"))
        expect(p.locator(".has-take")).to_have_count(3)
        scrub(0,.35)
        p.locator(".rec-remove").nth(1).click()
        expect(dialog).to_contain_text("删除第 2 段")
        expect(p.locator(".rec-segment").last).to_contain_text("产品演示")
        p.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        expect(p.locator(".has-take")).to_have_count(3)
        p.locator(".rec-remove").nth(1).click()
        # Simulate a transaction rollback once. The original must remain usable.
        p.evaluate("""()=>{
          const transaction=IDBDatabase.prototype.transaction;
          IDBDatabase.prototype.transaction=function(...args){
            const tx=transaction.apply(this,args);
            if(args[1]==='readwrite'){
              IDBDatabase.prototype.transaction=transaction;
              queueMicrotask(()=>tx.abort());
            }
            return tx;
          }
        }""")
        dialog.get_by_text("确认删除").click()
        expect(dialog).to_contain_text("原段落已保留")
        expect(p.locator(".has-take")).to_have_count(3)
        confirm_delete()
        expect(p.locator(".rec-segment").last).to_contain_text("产品演示")
        expect(p.locator(".has-take")).to_have_count(2)
        expect(label("段落标题")).to_have_value("开场介绍")
        assert abs(p.locator(".rec-head").evaluate("e=>parseFloat(e.style.left)")-35)<1
        timings=p.locator(".rec-segment > div").all_inner_texts()
        assert timings[0].split(" – ")[-1]==timings[1].split(" – ")[0]
        p.locator(".rec-remove").first.click()
        dialog.get_by_role("checkbox").check()
        shot("keep-script")
        confirm_delete()
        expect(p.locator(".has-take")).to_have_count(1)
        expect(p.locator(".rec-segment").first).to_contain_text("待录制")
        expect(p.locator(".rec-segment").first).to_contain_text("开场介绍")
        shot("deleted")
        # Asymmetric test camera with a white sensor-left edge. After rotation
        # this must appear at the top or bottom of the final portrait video.
        p.reload()
        p.locator('.rail [title="录制"]').click()
        p.set_viewport_size(dict(width=1440,height=900))
        label("切换项目").select_option("new")
        label("成片清晰度").select_option("720")
        if button("展开录制来源").is_visible():button("展开录制来源").click()
        p.evaluate("window.testAngle=90")
        camera.click()
        p.locator(".rec-source").filter(has_text="手机麦克风").click()
        expect(button("旋转 90°")).to_be_visible()
        expect(button("自动")).to_have_attribute("aria-pressed","true")
        p.wait_for_timeout(260)
        assert sample(640,32)[0]>200 and sample(640,680)[0]<60
        click("旋转 90°")
        p.evaluate("sendAngle(270)")
        p.wait_for_timeout(270)
        expect(button("旋转 180°")).to_be_visible()
        assert sample(1240,340)[0]>200 and sample(640,340)[1]>150
        click("自动")
        expect(button("旋转 270°")).to_be_visible()
        p.wait_for_timeout(200)
        assert sample(640,680)[0]>200
        click("开始录制")
        p.wait_for_timeout(700)
        p.evaluate("sendAngle(90)")
        expect(button("旋转 90°")).to_be_visible()
        p.wait_for_timeout(810)
        click("结束录制")
        expect(button("导出成片")).to_be_enabled()
        capture("orientation","导出成片")
        click("AI 智能初剪")
        ai=p.get_by_role("dialog",name="AI智能初剪")
        expect(ai).to_be_visible()
        with p.expect_download(timeout=10000) as ai_download:
            ai.get_by_text("导出分析文件",exact=True).click()
        ai_file=folder/"ai-analysis.json"
        ai_download.value.save_as(ai_file)
        assert json.loads(ai_file.read_text(encoding="utf-8"))["format"]=="loop-recording-ai-edit-v1"
        ai.get_by_text("关闭",exact=True).click()
        click("选择屏幕或窗口")
        camera.click()
        p.locator(".rec-source").filter(has_text="手机麦克风").click()
        p.locator(".rec-source").filter(has_text="手机投屏").click()
        button("收起录制来源").click()
        label("选择主画面").select_option("phone:A")
        p.wait_for_timeout(320)
        canvas=p.locator(".rec-view canvas")
        dim=canvas.bounding_box()
        assert abs(dim["width"]/dim["height"]-9/16)<.02 and dim["height"]>300,dim
        click("旋转 0°")
        expect(button("旋转 90°")).to_be_visible()
        click("自动")
        expect(button("旋转 0°")).to_be_visible()
        shot("native-portrait")
        label("选择主画面").select_option("desktop")
        p.wait_for_timeout(250)
        def move_by(node,dx,dy):
            rect=node.bounding_box()
            drag(rect["x"]+rect["width"]/2,rect["y"]+rect["height"]/2,dx,dy)
            p.wait_for_timeout(190)
        def into(node,x,y):
            rect=node.bounding_box()
            sx=rect["x"]+rect["width"]/2
            sy=rect["y"]+rect["height"]/2
            dest=canvas.bounding_box()
            drag(sx,sy,dest["x"]+dest["width"]*x-sx,dest["y"]+dest["height"]*y-sy)
            p.wait_for_timeout(240)
        divider=label("调整主画面和其他画面大小")
        old=p.locator(".rec-stage").bounding_box()["width"]
        move_by(divider,-100,0)
        assert p.locator(".rec-stage").bounding_box()["width"]<old-70
        old=tile(front).bounding_box()["width"]
        move_by(label("调整副画面大小"),44,0)
        assert tile(front).bounding_box()["width"]>old+28
        assert tile(phone).locator("canvas").evaluate("e=>e.width/e.height<.6")
        shot("balanced")
        divider.dblclick()
        p.wait_for_timeout(160)
        assert abs(float(divider.get_attribute("aria-valuenow"))-64)<1
        move_by(tile(front),0,-95)
        expect(label("选择主画面")).to_have_value("desktop")
        expect(button("导播模式")).to_have_attribute("aria-pressed","true")
        into(tile(phone),.85,.5)
        expect(button("画中画")).to_have_attribute("aria-pressed","true")
        expect(p.locator(".rec-layer")).to_have_attribute("data-key","phone:A")
        expect(button("加入画布"+front)).to_be_visible()
        assert sample(1088,360)[0]>160
        # Shrink the main image from the lower-right, then move it independently.
        c=canvas.bounding_box()
        canvas.click(position=dict(x=38,y=42))
        layer=p.locator(".rec-layer")
        expect(layer).to_have_attribute("data-key","desktop")
        p.wait_for_timeout(120)
        move_by(layer.locator("button").last,-.43*c["width"],-.43*c["height"])
        rect=layer.bounding_box()
        assert .54<rect["width"]/c["width"]<.6,rect
        cx=rect["x"]+rect["width"]/2
        cy=rect["y"]+rect["height"]/2
        drag(cx,cy,c["width"]*.06,c["height"]*.2)
        p.wait_for_timeout(210)
        assert sample(310,360)[2]>100 and max(sample(310,55)[:3])<35
        assert sample(1088,360)[0]>160
        into(button("加入画布"+front),.41,.45)
        expect(layer).to_have_attribute("data-key","camera:A")
        rect=layer.bounding_box()
        move_by(layer.locator("button").last,-.1*c["width"],-.25*c["height"])
        assert layer.bounding_box()["height"]<rect["height"]*.8
        move_by(layer,c["width"]*.05,c["height"]*.15)
        assert abs(layer.bounding_box()["x"]-rect["x"]-c["width"]*.05)<5
        shot("arranged")
        click("移出画布")
        assert button("加入画布"+front).is_visible()
        click("录制新段")
        p.wait_for_timeout(640)
        into(button("加入画布"+front),.43,.5)
        p.wait_for_timeout(750)
        click("结束录制")
        expect(button("导出成片")).to_be_enabled()
        capture("canvas","导出本段")
        click("导播模式")
        button("展开录制来源").click()
        click("选择屏幕或窗口")
        camera.click()
        p.locator(".rec-source").filter(has_text="手机投屏").click()
        p.locator(".rec-source").filter(has_text="手机麦克风").click()
        label("选择主画面").select_option("desktop")
        select_source(front).uncheck()
        into(tile(front),.5,.5)
        expect(p.locator(".rec-feedback")).to_contain_text("仅监看的画面不能加入成片")
        expect(button("导播模式")).to_have_attribute("aria-pressed","true")
        click("录制新段")
        p.wait_for_timeout(680)
        into(tile(phone),.5,.5)
        expect(button("画中画")).to_have_attribute("aria-pressed","true")
        expect(p.locator(".rec-shelf canvas")).to_have_count(1)
        p.wait_for_timeout(710)
        click("结束录制")
        expect(button("导出成片")).to_be_enabled()
        click("分轨素材")
        expect(entries.filter(has_text="前摄")).to_have_count(0)
        expect(entries).to_have_count(3)
        p.locator(".rec-files").get_by_text("关闭").click()
        capture("drop-live","导出本段")
        p.reload()
        p.locator('.rail [title="录制"]').click()
        scrub(1,.84)
        p.wait_for_timeout(410)
        assert sample(550,360)[1]>150 and sample(1088,360)[0]>150 and max(sample(310,55)[:3])<35
        shot("arranged-review")
        print("PASS sensor rotation, manual lock, native portrait, splitters, layer transforms and export")
        # Canvas controls and phone shell. Verify the encoded video, not CSS decorations.
        p.reload()
        p.locator('.rail [title="录制"]').click()
        p.set_viewport_size(dict(width=1440,height=900))
        label("切换项目").select_option("new")
        if button("展开录制来源").is_visible():button("展开录制来源").click()
        p.evaluate("window.testAngle=90")
        p.locator(".rec-source").filter(has_text="手机投屏").click()
        p.locator(".rec-source").filter(has_text="手机麦克风").click()
        size_button=button("画布尺寸")
        size_button.click()
        expect(label("画布宽度")).to_have_value("1920")
        label("画布宽度").fill("999")
        expect(button("应用尺寸")).to_be_disabled()
        label("画布宽度").fill("4096")
        label("画布高度").fill("4096")
        expect(button("应用尺寸")).to_be_disabled()
        p.keyboard.press("Escape")
        expect(size_button).to_contain_text("1920 × 1080")
        label("成片清晰度").select_option("custom")
        for x,y in [(1,1),(4,3),(3,4),(4,5),(21,9),(16,9),(9,16)]:
            button(f"{x}:{y}").click()
            assert abs(int(label("画布宽度").input_value())/int(label("画布高度").input_value())-x/y)<.001
        button("交换宽高").click()
        expect(label("画布宽度")).to_have_value("1920")
        button("交换宽高").click()
        shot("size-presets")
        click("应用尺寸")
        label("成片清晰度").select_option("720")
        expect(size_button).to_contain_text("720 × 1280")
        canvas=p.locator(".rec-view canvas")
        expect(canvas).to_have_attribute("width","720")
        expect(canvas).to_have_attribute("height","1280")
        frame_choice=p.get_by_role("combobox",name="手机边框",exact=True)
        expect(frame_choice).to_have_value("")
        for finish in ("原色钛","石墨黑","雾银"):
            frame_choice.select_option(label=finish)
            p.wait_for_timeout(180)
            assert sample(20,640)[0]<95 and sample(360,640)[0]>180
        shot("silver")
        click("开始录制")
        expect(size_button).to_be_disabled()
        p.wait_for_timeout(740)
        frame_choice.select_option(label="无边框")
        p.wait_for_timeout(740)
        click("结束录制")
        expect(button("导出成片")).to_be_enabled()
        capture("phone-frame","导出成片",720,1280)
        click("分轨素材")
        with p.expect_download() as info:
            p.locator(".rec-files-list button").filter(has_text="投屏").click()
        raw=folder/"phone-plain.webm"
        info.value.save_as(raw)
        plain=subprocess.check_output(["ffmpeg","-v","error","-i",raw,"-frames:v","1","-f","rawvideo","-pix_fmt","rgb24","-"])
        assert len(plain)==180*320*3 and plain[0]>180
        p.locator(".rec-files").get_by_text("关闭").click()
        label("切换项目").select_option("new")
        size_button.click()
        label("比例宽").fill("5")
        label("比例高").fill("4")
        expect(label("锁定比例")).to_be_checked()
        label("画布宽度").fill("1000")
        expect(label("画布高度")).to_have_value("800")
        shot("size-custom")
        click("应用尺寸")
        click("选择屏幕或窗口")
        p.locator(".rec-source").filter(has_text="手机投屏").click()
        p.locator(".rec-source").filter(has_text="手机麦克风").click()
        button("收起录制来源").click()
        expect(canvas).to_have_attribute("width","1000")
        expect(canvas).to_have_attribute("height","800")
        into(tile(phone),.72,.50)
        expect(layer).to_have_attribute("data-key","phone:A")
        expect(canvas).to_be_focused()
        p.keyboard.press("Delete")
        expect(button("加入画布"+phone)).to_be_visible()
        into(button("加入画布"+phone),.72,.50)
        frame_choice.select_option(label="原色钛")
        p.wait_for_timeout(200)
        screen=canvas.bounding_box()
        rect=layer.bounding_box()
        assert abs((rect["x"]+rect["width"]/2-screen["x"])/screen["width"]-.72)<.02
        assert abs(screen["width"]/screen["height"]-1.25)<.01
        label("本段提词").fill("保留提词")
        label("本段提词").press("Backspace")
        expect(layer).to_have_attribute("data-key","phone:A")
        canvas.click(position=dict(x=screen["width"]*.72,y=screen["height"]*.5))
        p.keyboard.press("Backspace")
        expect(button("加入画布"+phone)).to_be_visible()
        into(button("加入画布"+phone),.72,.50)
        expect(frame_choice).to_have_value("原色钛")
        shot("remove-layer")
        click("开始录制")
        p.wait_for_timeout(700)
        button("从画布移除"+phone).click()
        expect(button("加入画布"+phone)).to_be_visible()
        p.wait_for_timeout(780)
        click("结束录制")
        expect(button("导出成片")).to_be_enabled()
        capture("custom-output","导出本段",1000,800)
        click("分轨素材")
        expect(p.locator(".rec-files-list button").filter(has_text="投屏")).to_have_count(1)
        p.locator(".rec-files").get_by_text("关闭").click()
        p.reload()
        p.locator('.rail [title="录制"]').click()
        expect(size_button).to_contain_text("1000 × 800")
        scrub(0,.22)
        p.wait_for_timeout(400)
        assert sample(720,400)[0]>170
        scrub(0,.88)
        p.wait_for_timeout(400)
        assert sample(720,400)[0]<70
        print("PASS canvas sizes, phone shells, removal and raw tracks")
        assert not errors,errors
        print("PASS recording")
    except Exception:
        print(p.locator("body").inner_text()[:1300],errors)
        shot("failure")
        raise
    finally:
        p.close()

if __name__=="__main__":
    with sync_playwright() as pw, tempfile.TemporaryDirectory() as tmp:
        b=pw.chromium.launch(channel="msedge" if sys.platform=="win32" else None)
        try: exercise(b,Path(output or tmp))
        finally: b.close()
