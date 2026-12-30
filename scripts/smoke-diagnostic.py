"""Run from the repository root after a NODE_ENV=development Vite build into output/diagnostic-preview/mock.
Uses only a temporary loopback hub, mock client and synthetic records."""
import os, sys, tempfile, json, time, threading, http.server, functools, socket, subprocess, ssl, http.client
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

out=Path(os.getenv("LOOP_DIAGNOSTIC_PREVIEW", "output/diagnostic-preview"))
source=Path("agent/eval/console/server.ts")
class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self,*args):pass

def click(page,name):
    page.get_by_role("button",name=name,exact=True).click()

def run(p,base,desktop):
    errors=[]
    p.set_default_timeout(7500)
    p.on("pageerror", lambda e:errors.append(str(e)))
    approved=[False]
    p.on("dialog", lambda d: d.accept() if approved[0] else d.dismiss())
    p.goto(base+"/#devices")
    expect(p.get_by_label("工作区",exact=True)).to_have_value("local")
    rd=p.locator(".rd")
    expect(rd).to_contain_text("还没有诊断记录")
    click(p,"开启接收")
    click(p,"生成配对码")
    invite=rd.get_by_label("配对码",exact=True).input_value()
    address=rd.locator(".rd-mint").first.inner_text()
    assert address.startswith("127.0.0.1:")
    click(p,"撤销配对码")
    expect(rd.locator(".rd-invite")).to_have_count(0)
    click(p,"生成配对码")
    def api(path, token, payload=None,extra=None):
        client=http.client.HTTPSConnection("127.0.0.1",int(address.split(":")[1]),context=ssl._create_unverified_context(),timeout=4)
        client.request("GET" if payload is None else "POST","/v1/"+path,payload,{"Authorization":"Bearer "+token,**(extra or {})})
        resp=client.getresponse()
        raw=resp.read()
        client.close()
        assert resp.status in [200,204],(resp.status,raw)
        return json.loads(raw) if raw else None
    now=int(time.time()*1000)
    policy=dict(modules=["pc","tool","phone","plugin"],detail=True,auto=True,live=True,ai=False)
    data=dict(alias="QA Mac",os="macos",version="0.2.39",since=now-86400000,expires=now+3600000,policy=policy)
    code=rd.get_by_label("配对码",exact=True).input_value()
    assert code!=invite
    token=api("pair",code.split(".")[-1],json.dumps(data))["token"]
    def sync():return api("next",token,extra={"x-loop-version":"0.2.39"})
    sync()
    p.reload()
    expect(rd).to_contain_text("QA Mac")
    click(p,"调取日志")
    expect(rd).to_contain_text("等待设备返回")
    job=sync()["job"]
    assert job["modules"]==policy["modules"]
    head=dict(schema=1,os="macos",version=data["version"],modules=job["modules"],detail=True,ai=False,truncated=False,log=True)
    for field in ["from","to"]:head[field]=job[field]
    events=[dict(at=now-1500*i,area=area,kind=kind,state=state,ms=i*100,ref=3,cause=cause,seq=1)
      for i,(area,kind,state,cause) in enumerate([("pc","codex","failed","motion"),("phone","vision","failed","timeout"),("tool","phone_task","done","none"),("pc","computer","start","none")])]
    raw="\n".join(map(json.dumps,[head,*events]))
    api("push",token,raw,{"x-mode":"manual","x-batch":job["id"]})
    p.reload()
    expect(rd.locator(".rd-event")).to_have_count(4)
    expect(rd.get_by_text("交给 Codex 分析")).to_be_disabled()
    p.screenshot(path=out/"console.png",full_page=True)
    click(rd,"仅失败 · 2")
    expect(rd.locator(".rd-event")).to_have_count(2)
    rd.get_by_label("筛选模块").select_option("pc")
    expect(rd.locator(".rd-event")).to_have_count(1)
    click(rd,"实时诊断 10 分钟 · 全部已授权项")
    expect(rd).to_contain_text("实时诊断将于")
    assert sync()["liveUntil"]>now
    click(rd,"停止实时及待处理请求")
    expect(rd).not_to_contain_text("实时诊断将于")
    assert sync()["liveUntil"]==0
    click(rd,"移除并清理记录")
    expect(rd).to_contain_text("QA Mac")
    p.emulate_media(color_scheme="light")
    p.set_viewport_size({"width":390,"height":820})
    for label in ("生成配对码", "调取日志"):
        contrast=rd.get_by_role("button",name=label,exact=True).evaluate("""button=>{
            const style=getComputedStyle(button)
            const luminance=color=>color.match(/[0-9.]+/g).slice(0,3).reduce((sum,c,i)=>{
                const x=Number(c)/255
                return sum+[.2126,.7152,.0722][i]*(x<=.04045?x/12.92:((x+.055)/1.055)**2.4)
            },0)
            const a=luminance(style.color), b=luminance(style.backgroundColor)
            return (Math.max(a,b)+.05)/(Math.min(a,b)+.05)
        }""")
        assert contrast>=4.5,(label,contrast)
    p.screenshot(path=out/"narrow.png",full_page=True)
    assert rd.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
    f=rd.locator("input[type=file]")
    def upload(body):f.set_input_files({"name":"test.jsonl","mimeType":"application/json","buffer":body.encode()})
    upload("invalid")
    expect(rd.get_by_role("alert")).to_be_visible()
    upload(raw)
    expect(rd).to_contain_text("离线包 ·")
    approved[0]=True
    click(rd,"移除并清理记录")
    expect(rd).not_to_contain_text("离线包 ·")
    p.set_viewport_size({"width":1440,"height":960})
    click(rd,"查看实时追踪")
    trace=p.locator(".lt")
    expect(trace).to_contain_text("重新配对")
    click(trace,"管理测试设备")
    click(rd,"生成配对码")
    policy.update(level="deep",modules=["pc","tool","phone","plugin","skill","app","model","agent"])
    data.update(alias="Trace Mac",policy=policy,expires=int(time.time()*1000)+3600000,since=int(time.time()*1000)-1000)
    token=api("pair",rd.get_by_label("配对码",exact=True).input_value().split(".")[-1],json.dumps(data))["token"]
    sync()
    rd.locator(".rd-device").filter(has_text="Trace Mac").click()
    click(rd,"查看实时追踪")
    approved[0]=False
    click(trace,"深度调试")
    assert "capture" not in sync()
    click(trace,"开始追踪 10 分钟")
    expect(trace).to_contain_text("等待新任务")
    ticket=sync()["capture"]
    assert ticket["level"]=="trace"
    # Re-launching must leave the first hub and its in-progress session intact.
    duplicate=subprocess.run([bun,str(path)],env=env,capture_output=True,timeout=12)
    assert duplicate.returncode==0,duplicate.stderr.decode(errors="replace")
    assert base.encode() in duplicate.stdout and sync()["capture"]==ticket
    api("next",token,extra={"x-loop-version":"0.2.39","x-capture":ticket["id"]})
    expect(trace).to_contain_text("追踪已就绪")
    stamp=int(time.time()*1000)
    def event(num,span,parent,kind,name,state,**kw):
        return dict(run="Q"*32,at=stamp+num*60,order=num,span=span,kind=kind,name=name,state=state,**({"parent":parent} if parent else {}),**kw)
    pack=[event(0,"root",None,"turn","chat","start"),event(1,"s1","root","context","input","loaded",chars=24),
       event(2,"s2","root","policy","loop-core","loaded",rev="0f84e249ab",chars=650),
       event(3,"s3","root","catalog","skills","offered",catalog=["video-production","xhs.publish","product-research"]),
       event(4,"s4","root","tool","use_skill","start",target="video-production"),
       event(5,"s4","root","tool","use_skill","called",ms=60),event(6,"s6","s4","skill","video-production","loaded",rev="0ffffa2123",source="builtin",catalog=["computer_task"],chars=850),
       event(7,"s7","root","tool","computer_task","start"),event(8,"s7","root","tool","computer_task","called",ms=60),
       event(9,"d1","s7","pc","computer_task","start"),event(10,"d1_1","d1","plugin","render_motion","failed"),
       event(11,"d1","s7","pc","computer_task","failed",ms=120),event(12,"s9","root","model","usage","done",input=2092,output=643),event(13,"root",None,"turn","chat","done",ms=780)]
    def push(events):api("trace",token,chr(10).join(map(json.dumps,events)),{"x-capture":ticket["id"]})
    push(pack[:5])
    expect(trace.locator(".lt-event")).to_have_count(5)
    push(pack[5:]+[dict(pack[0],run="R"*32)])
    expect(trace.locator(".lt-event")).to_have_count(14)
    trace.locator(".lt-event").filter(has_text="读取技能").click()
    expect(trace).to_contain_text("0ffffa2123")
    expect(trace).to_contain_text("技能声明工具 · computer_task")
    expect(trace).to_contain_text("候选目录 · 3 个")
    trace.get_by_placeholder("输入技能 ID 或点击上方候选").fill("video-production")
    trace.get_by_label("校准判断").select_option("execution")
    click(trace,"保存校准标注")
    expect(trace).to_contain_text("已保存到本机")
    p.screenshot(path=out/"trace.png",full_page=True)
    click(trace,"回放")
    expect(trace.locator(".lt-event")).to_have_count(1)
    click(trace,"回到最新")
    trace.get_by_placeholder("筛选技能或工具").fill("no-match")
    click(trace,"清除筛选")
    p.set_viewport_size({"width":390,"height":830})
    p.screenshot(path=out/"trace-narrow.png",full_page=True)
    assert trace.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
    click(trace,"停止追踪")
    expect(trace).to_contain_text("开始追踪 10 分钟")
    assert "capture" not in sync()
    trace.locator(".lt-runs button").filter(has_text="RRRRRRR").click()
    expect(trace.locator(".lt-event")).to_have_count(1)
    trace.locator(".lt-runs button").filter(has_text="QQQQQQQ").click()
    expect(trace.get_by_label("校准判断")).to_have_value("execution")
    approved[0]=True
    click(trace,"深度调试")
    expect(trace).to_contain_text("等待客户端就绪")
    ticket=sync()["capture"]
    assert ticket["level"]=="deep"
    api("next",token,extra={"x-loop-version":"0.2.39","x-capture":ticket["id"]})
    push([dict(pack[0],run="D"*32),dict(pack[1],run="D"*32,preview="仅合成测试数据")])
    click(trace,"查看本次新任务")
    expect(trace).to_contain_text("仅合成测试数据")
    click(trace,"停止追踪")
    expect(trace).to_contain_text("开始追踪 10 分钟")
    click(trace,"管理测试设备")
    expect(rd.get_by_role("button",name="查看实时追踪")).to_be_visible()
    approved[0]=True
    click(rd,"停止接收")
    expect(rd).to_contain_text("已关闭")
    p.set_viewport_size({"width":1440,"height":960})
    p.goto(desktop+"/?mock")
    p.locator(".rail button").filter(has_text="设置").first.click()
    click(p,"运行环境与诊断")
    panel=p.locator(".ld")
    click(panel,"连接诊断中心")
    click(panel,"查找中心")
    panel.get_by_placeholder("例如 设计组 Mac").fill("QA Mac")
    code=panel.get_by_placeholder("粘贴调试台生成的配对码")
    code.fill("LD1.other.demo")
    click(panel,"查找中心")
    address=panel.get_by_placeholder("192.168.1.100:17323")
    expect(address).to_have_value("")
    click(panel,"使用本机地址")
    click(panel,"查找中心")
    expect(address).to_have_value("127.0.0.1:17323")
    address.fill("192.168.1.100:17323")
    expect(panel.get_by_role("alert")).to_contain_text("不同接收中心")
    expect(panel.get_by_role("button",name="确认授权并连接")).to_be_disabled()
    code.fill("invalid")
    click(panel,"确认授权并连接")
    expect(panel.get_by_role("alert")).to_be_visible()
    click(panel,"使用本机地址")
    code.fill("LD1.sample.demo")
    expect(address).to_have_value("192.168.1.100:17323")
    approved[0]=False
    click(panel,"确认授权并连接")
    expect(code).to_have_value("LD1.sample.demo")
    panel.get_by_role("switch").first.click()
    panel.get_by_role("switch").nth(1).click()
    panel.get_by_role("switch").nth(2).click()
    panel.get_by_text("仅基础诊断",exact=True).click()
    p.get_by_text("深度调试",exact=True).last.click()
    expect(panel).to_contain_text("仍可能包含私人内容")
    panel.screenshot(path=out/"authorization.png")
    approved[0]=True
    click(panel,"确认授权并连接")
    expect(panel).to_contain_text("已连接")
    p.locator(".theme-trigger").first.click()
    panel.screenshot(path=out/"connected.png")
    click(panel,"解除授权")
    expect(panel).to_contain_text("未授权")
    click(panel,"导出诊断包")
    click(panel,"选择保存位置")
    expect(panel).to_contain_text("已取消导出")
    assert not errors,errors
    print("OK · pairing, pull, live/stop, filters, file, revoke, consent, cancel, light/narrow, trace, deep, concurrent turns, replay, calibration")

if __name__=="__main__":
    assert (out/"mock/index.html").exists()
    assert source.read_bytes().count(b"new DiagnosticHub(folder)") == 1, "Missing loopback fixture hook"
    with tempfile.TemporaryDirectory() as tmp, tempfile.NamedTemporaryFile(dir=source.parent,suffix=".ts",delete=False) as f:
        path=Path(f.name)
        f.write(source.read_bytes().replace(b"new DiagnosticHub(folder)",b"new DiagnosticHub(folder,true)"))
        f.close()
        with socket.socket() as s:
            s.bind(("127.0.0.1",0))
            port=s.getsockname()[1]
        env=dict(os.environ,LOOP_DB=tmp+"/loop.db",LOOP_LENS_DIR=tmp+"/lens",LOOP_CONSOLE_DIR=tmp,LOOP_CONSOLE_PORT=str(port),LOOP_EXPERIENCE_ORIGIN="")
        web=http.server.ThreadingHTTPServer(("127.0.0.1",0),functools.partial(Quiet,directory=str(out/"mock")))
        threading.Thread(target=web.serve_forever,daemon=True).start()
        import shutil
        env.pop("LOOP_OPEN_DIAGNOSTICS",None)
        env.pop("LOOP_OPEN_CONSOLE",None)
        bun=os.getenv("BUN_BIN") or shutil.which("bun") or "bun"
        service=subprocess.Popen([bun,str(path)],env=env)
        try:
            with sync_playwright() as pw:
                b=pw.chromium.launch(channel="msedge" if sys.platform=="win32" else "chrome")
                p=b.new_page(viewport={"width":1440,"height":960},color_scheme="dark")
                try:run(p,"http://127.0.0.1:"+str(port),"http://127.0.0.1:"+str(web.server_port))
                except Exception:
                    print(p.locator("body").inner_text()[-600:])
                    raise
                finally:b.close()
        finally:
            service.terminate()
            service.wait()
            web.shutdown()
            path.unlink(missing_ok=True)
