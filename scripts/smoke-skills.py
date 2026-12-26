"""Exercise the actual console with an isolated repository and simulated HTTPS data."""
import json, os, shutil, socket, subprocess, sys, tempfile, time, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

out = Path("output/diagnostic-preview")
source = Path("agent/eval/console/server.ts")
out.mkdir(parents=True, exist_ok=True)
doc = "---\nname: 测试选题\ndescription: 为周报挑选合适的主题\n---\n\n生成三个选题。\n"

def run(p, url, root):
    errors = []
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.on("dialog", lambda d: d.accept())
    p.set_default_timeout(15000)
    expect.set_options(timeout=15000)
    def click(name):
        p.get_by_role("button", name=name, exact=True).click()
    def field(name):
        return p.get_by_label(name,exact=True)
    p.goto(url+"/#skills")
    click("切换到本地工作区")
    bundled = sum(1 for folder in (root/"skills").iterdir() if folder.is_dir() and folder.name!="playbooks"
                  for item in folder.iterdir() if (item/"SKILL.md").is_file() or
                  (item.is_file() and item.suffix==".md" and item.stem!="README"))
    expect(p.locator(".sk-scroll button")).to_have_count(bundled)
    p.screenshot(path=out/"skills.png")
    original=field("技能正文").input_value()
    click("关联来源")
    p.get_by_placeholder("https://github.com/作者/仓库").fill("https://example.org/link")
    click("读取来源")
    click("确认关联")
    expect(field("技能正文")).to_have_value(original)
    click("暂停监控")
    expect(p.locator(".sk-card")).to_contain_text("监控已暂停")
    p.get_by_role("button",name="上游更新 0").click()
    expect(p.locator(".sk-list")).to_contain_text("暂无待处理更新")
    click("查看全部")
    click("＋ 录入技能")
    p.get_by_placeholder("https://github.com/作者/仓库").fill("bad")
    click("读取来源")
    expect(p.get_by_role("alert")).to_contain_text("无效")
    p.get_by_placeholder("https://github.com/作者/仓库").fill("https://example.org/doc")
    click("读取来源")
    field("目录标识").fill("demo")
    click("保存为候选")
    expect(field("技能正文")).to_have_value(doc)
    with p.expect_download() as download:
        click("下载试用包")
    assert download.value.suggested_filename.startswith("trial-general-demo")
    field("审核人").fill("测试")
    field("试用场景和结果").fill("周报试用通过")
    field("回归用例和结果").fill("非目标任务未触发")
    field("已实测，试用和回归均通过").check()
    click("登记验证")
    click("确认发布到本机仓库")
    expect(p.locator(".sk-card")).to_contain_text("1 次本机提交")
    assert (root/"skills/general/demo/SKILL.md").read_text(encoding="utf8")==doc
    click("检查此项")
    expect(p.locator(".sk-card")).to_contain_text("上游有更新")
    click("上游改动")
    expect(p.locator(".sk-card pre:visible")).to_contain_text("新增")
    click("忽略此版")
    click("恢复此版提醒")
    click("三方合并到候选")
    expect(p.locator(".sk-card")).to_contain_text("正在审核此版本")
    p.screenshot(path=out/"skill-compare.png")
    click("编辑")
    expect(field("技能正文")).to_have_value(doc+"新增建议\n")
    click("实时追踪 →")
    p.get_by_role("button",name="能力全景",exact=False).first.click()
    expect(p.locator(".sk-card")).to_contain_text("正在审核此版本")
    click("放弃候选")
    expect(p.locator(".sk-card")).to_contain_text("三方合并到候选")
    click("＋ 录入技能")
    click("粘贴原文")
    field("SKILL.md 原文").fill(doc+"新文档")
    click("预览技能")
    field("目录标识").fill("demo")
    click("保存为候选")
    expect(p.get_by_role("alert")).to_contain_text("已存在")
    field("目录标识").fill("demo2")
    click("保存为候选")
    expect(field("技能正文")).to_have_value(doc+"新文档")
    click("放弃候选")
    click("＋ 录入技能")
    click("本机文件")
    field("技能文件").set_input_files({"name":"SKILL.md","mimeType":"text/markdown","buffer":doc.encode()})
    expect(p.locator(".sk-card")).to_contain_text("1 份文档")
    click("返回列表")
    click("上游更新 1")
    expect(p.locator(".sk-card")).to_contain_text("上游有更新")
    p.set_viewport_size({"width":390,"height":844})
    p.emulate_media(color_scheme="light")
    p.get_by_role("button",name="检查此项").hover()
    p.screenshot(path=out/"skill-small.png",full_page=True)
    assert p.evaluate("document.documentElement.scrollWidth <= innerWidth"),p.evaluate("document.documentElement.scrollWidth")
    assert not errors,errors
    print("PASS · built-in index, invalid/retry, import, trial ZIP, review, Git, diff, ignore, merge, trace return, duplicate, discard, file, narrow")

with tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp)
    shutil.copytree("skills",root/"skills")
    for args in [["init","-q"],["config","user.name","tester"],["config","user.email","tester@example.org"],["config","commit.gpgsign","false"],["add","skills"],["commit","-qm","test"]]:
        subprocess.run(["git",*args],cwd=root,check=True,capture_output=True)
    with tempfile.NamedTemporaryFile(dir=source.parent,suffix=".ts",delete=False) as f:
        path=Path(f.name)
        code=source.read_text(encoding="utf8")
        hook="const library=new SkillLibrary(folder,undefined,hub.db);"
        assert hook in code
        code=code.replace(hook,'import {snapshot} from "./skill-source";let calls=0;const library=new SkillLibrary(folder,folder,hub.db,async source=>{if(source.url==="bad")throw Error("无效地址");return snapshot({"SKILL.md":'+json.dumps(doc)+'+(source.url.endsWith("/doc")&&calls++?"新增建议\\n":"")},source)});')
        f.write(code.encode())
    with socket.socket() as s:
        s.bind(("127.0.0.1",0))
        port=s.getsockname()[1]
    url="http://127.0.0.1:"+str(port)
    env=dict(os.environ,LOOP_DB=tmp+"/loop.db",LOOP_LENS_DIR=tmp+"/lens",LOOP_CONSOLE_DIR=tmp,LOOP_CONSOLE_PORT=str(port),LOOP_EXPERIENCE_ORIGIN="")
    for key in ["LOOP_OPEN_CONSOLE","LOOP_OPEN_SKILLS","LOOP_OPEN_DIAGNOSTICS"]:env.pop(key,None)
    service=subprocess.Popen([os.getenv("BUN_BIN") or shutil.which("bun") or "bun",str(path)],env=env)
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(channel="msedge" if sys.platform=="win32" else "chrome")
            p=b.new_page(viewport={"width":1440,"height":960},color_scheme="dark")
            for _ in range(50):
                try:
                    urllib.request.urlopen(url,timeout=1).close()
                    break
                except OSError:time.sleep(.1)
            try:run(p,url,root)
            except Exception:
                print(p.locator(".sk-toast").all_text_contents(),p.locator("body").inner_text()[-180:])
                raise
            finally:b.close()
    finally:
        service.terminate()
        service.wait()
        path.unlink(missing_ok=True)
