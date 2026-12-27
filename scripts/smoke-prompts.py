"""Check diagnostic → prompt → runtime → comparison on an isolated checkout."""
import os, json, runpy, subprocess, shutil, time, uuid, hashlib
from pathlib import Path
from playwright.sync_api import expect

fixture=runpy.run_path(str(Path(__file__).with_name("smoke-skills.py")))
out=fixture["out"]

def verify(p,url,root):
    errors=[]
    p.on("pageerror",lambda error:errors.append(str(error)))
    p.on("dialog",lambda d:d.accept())
    p.set_default_timeout(7000)
    bun=os.getenv("BUN_BIN") or shutil.which("bun")
    release=root/"shared/loop-prompts.json"
    initial=release.read_bytes()
    (root/"src/loop").mkdir(parents=True)
    shutil.copy("src/loop/platforms.json",root/"src/loop")
    for d in ["prompts","operations","phone","skills","planner","computer"]:
        shutil.copytree("agent/"+d,root/"agent"/d)
    (root/"run.ts").write_text("""
        import {buildChatSystem} from "./agent/prompts/assemble";
        import {identity} from "./agent/prompts/core";
        import {livePrompt} from "./shared/live-prompts";
        for await(const line of console) {
          const text=livePrompt("identity",identity);
          const system=buildChatSystem({messages:[],accounts:[],skills:[],context:""});
          console.log(JSON.stringify({text,system}));
        }
        """,encoding="utf8")
    env=dict(os.environ,NODE_PATH=str(Path("agent/node_modules").resolve()))
    def read(proc):
        proc.stdin.write("read\n")
        proc.stdin.flush()
        return json.loads(proc.stdout.readline())
    def record(data,stop):
        uid=str(uuid.uuid4())
        stamp=int(time.time()*1000)
        text=data["text"]
        assert text in data["system"]
        part=dict(id="identity",kind="系统",source="agent/prompts/core.ts",chars=len(text),text=text,rev=hashlib.sha256(text.encode()).hexdigest()[:16])
        head=dict(id=uid,at=stamp,method="chat",route="full",mode="deep",question="测试问题",events=[],links=[],calls=[])
        call=dict(id=uid,at=stamp,role="chat",model="fixture",protocol="openai-completions",stop=stop,text="测试回答",status=200,input=300,output=100,ms=42,
            body=dict(messages=[dict(role="system",content=data["system"])]),parts=[part],decisions=[],tools=[],chars=len(text))
        folder=root/"lens"
        folder.mkdir(exist_ok=True)
        (folder/f"{stamp}-{uid}-deep.jsonl").write_text(json.dumps(head)+"\n"+json.dumps(dict(call=call))+"\n",encoding="utf8")
    def button(name):return p.get_by_role("button",name=name,exact=True)
    def click(name):button(name).click()
    def field(name):return p.get_by_label(name,exact=True)
    def shot(name):
        for width,scheme in [(390,"light"),(1440,"dark")]:
            p.set_viewport_size({"width":width,"height":960})
            p.emulate_media(color_scheme=scheme)
            assert p.evaluate("document.documentElement.scrollWidth<=innerWidth"),p.evaluate("document.documentElement.scrollWidth")
            p.screenshot(path=out/(name+"-"+scheme+".png"))
    def start(args):
        return subprocess.Popen([bun,*args],cwd=root,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,encoding="utf8")
    proc=start(["run.ts"])
    try:
        original=read(proc)
        record(original,"length")
        p.goto(url)
        expect(p.locator(".lp-priorities")).to_contain_text("模型输出达到上限")
        shot("console")
        field("搜索任务").fill("missing")
        click("清除筛选")
        p.locator(".lp-priorities button").first.click()
        click("核对并修改本轮提示词")
        first=p.locator(".pr-part").first
        expect(first).to_contain_text("正文一致")
        first.locator("summary").click()
        first.locator("button").first.click()
        body=field("提示词正文")
        expect(body).to_have_value(original["text"])
        body.fill("")
        expect(button("保存并生效")).to_be_disabled()
        body.fill(original["text"]+"\n本机测试修改")
        shot("editor")
        click("保存并生效")
        expect(button("查看复测")).to_be_visible()
        result=read(proc)
        assert result["text"].endswith("本机测试修改")
        assert "测试问题" not in release.read_text(encoding="utf8")
        subprocess.run([bun,"build","run.ts","--target=bun","--outfile=bundle.js"],env=env,cwd=root,check=True)
        click("查看复测")
        expect(p.locator(".lp-pair")).to_contain_text("暂无匹配记录")
        record(result,"stop")
        click("刷新复测")
        expect(p.get_by_text("已找到同问题",exact=False)).to_be_visible()
        shot("compare")
        button("查看请求").last.click()
        expect(p.get_by_role("button",name="诊断 ·")).to_be_visible()
        click("← 返回修改记录")
        click("编辑或恢复")
        p.get_by_text("修改记录 · 1",exact=True).click()
        p.locator(".lp-editor details details summary").first.click()
        click("恢复到这次修改前")
        expect(body).to_have_value(original["text"])
        assert read(proc)==original
        assert json.loads(initial)==json.loads(release.read_bytes())
        package=start(["bundle.js"])
        try:assert read(package)==result
        finally:package.terminate();package.wait()
        q=field("查找组件")
        q.fill("phone.skill.xhs.read_stats")
        expect(p.locator(".lp-editor")).to_contain_text("phone-skill.ts")
        body.fill(body.input_value()+"\n保留编辑")
        q.fill("prompt/identity")
        expect(p.locator(".lp-editor")).to_contain_text("身份与职责")
        q.fill("phone.skill.xhs.read_stats")
        assert body.input_value().endswith("保留编辑")
        shot("library")
        click("能力目录")
        p.get_by_role("button",name="规则").first.click()
        field("搜索能力").fill("identity")
        click("查看最近请求")
        click("← 返回能力目录")
        expect(field("搜索能力")).to_have_value("identity")
        click("编辑对应提示词")
        expect(body).to_have_value(original["text"])
        field("工作区").select_option("demo")
        expect(button("切换到本机编辑")).to_be_visible()
        expect(button("保存并生效")).to_have_count(0)
        click("切换到本机编辑")
        expect(body).to_have_value(original["text"])
        assert not errors,errors
        print("PASS local findings, edit, invalid, save, hot reload, verify, return, restore, build snapshot, draft, demo, light/dark and mobile")
    finally:
        proc.terminate()
        proc.wait()

if __name__=="__main__":fixture["isolated"](verify)
