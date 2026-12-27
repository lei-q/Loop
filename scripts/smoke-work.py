"""Verify the new home and skill lifecycle in an isolated repository."""
import json, runpy, sqlite3
from pathlib import Path
from playwright.sync_api import expect

fixture=runpy.run_path(str(Path(__file__).with_name("smoke-skills.py")))
out=fixture["out"]

def test(p,url,root):
    errors=[]
    p.on("pageerror",lambda e:errors.append(str(e)))
    p.on("dialog",lambda d:d.accept())
    p.set_default_timeout(7000)
    def button(name):
        return p.get_by_role("button",name=name,exact=True)
    def click(name):
        button(name).click()
    def field(name):
        return p.get_by_label(name,exact=True)
    def fits():
        assert p.evaluate("document.documentElement.scrollWidth<=innerWidth"),p.evaluate("document.documentElement.scrollWidth")
    def note(value):
        expect(field("处理说明")).to_have_value("")
        field("处理说明").fill(value)
    def check_widths(name):
        fits()
        p.screenshot(path=out/(name+".png"))
        p.set_viewport_size({"width":390,"height":844})
        p.emulate_media(color_scheme="light")
        fits()
        p.screenshot(path=out/(name+"-small.png"))
        p.set_viewport_size({"width":1440,"height":960})
        p.emulate_media(color_scheme="dark")
    p.goto(url)
    expect(p.get_by_text("等待本机模型请求")).to_be_visible()
    check_widths("work-home")
    click("提示词与能力")
    click("技能管理")
    def preview(name,description,body):
        click("＋ 录入技能")
        click("粘贴原文")
        field("SKILL.md 原文").fill("---\nname: "+name+"\ndescription: "+description+"\n---\n\n"+body+"\n")
        click("预览技能")
    preview("小红书规则","小红书平台规则","新测试内容")
    expect(field("分类")).to_have_value("platforms")
    expect(field("目录标识")).to_have_value("xhs")
    p.get_by_role("button",name="合并到此技能").first.click()
    click("编辑")
    expect(field("技能正文")).to_contain_text("新测试内容")
    click("放弃候选")
    preview("临时技能","复盘执行结果","提炼经验")
    expect(field("分类")).to_have_value("learning")
    field("目录标识").fill("test-lifecycle")
    click("保存为候选")
    def release(trial):
        if trial:
            with p.expect_download():click("下载试用包")
        field("审核人").fill("测试")
        field("试用场景和结果").fill("单项通过")
        field("回归用例和结果").fill("无误触发")
        field("已实测，试用和回归均通过").check()
        click("登记验证")
        click("确认发布到本机仓库")
        expect(button("确认发布到本机仓库")).to_have_count(0,timeout=15000)
    release(True)
    path=root/"skills/conversation/learning/test-lifecycle/SKILL.md"
    original=path.read_bytes()
    sid="conversation.learning.test-lifecycle"
    click("停用本机")
    expect(button("启用本机")).to_be_visible()
    def disabled():
        return json.loads((root/"settings.json").read_text(encoding="utf8"))["skills"]["disabled"]
    assert disabled()==[sid]
    click("归档")
    click("恢复归档")
    click("启用本机")
    expect(button("停用本机")).to_be_visible()
    assert disabled()==[]
    with sqlite3.connect(root/"loop.db") as db:
        db.executescript("create table job(skill_id text,enabled integer);create table run(skill_id text,status text);")
        db.execute("insert into job values(?,0)",(sid,))
    click("检查依赖与删除")
    expect(p.locator(".sk-card")).to_contain_text("仍有排程")
    expect(button("生成删除候选")).to_have_count(0)
    check_widths("work-dependencies")
    with db:db.execute("delete from job")
    db.close()
    click("检查依赖与删除")
    expect(button("生成删除候选")).to_be_disabled()
    field("输入技能标识 "+sid).fill(sid)
    click("生成删除候选")
    assert path.exists()
    release(False)
    assert not path.exists()
    p.get_by_text("发布与回滚 · 2 次本机提交").click()
    button("生成回滚候选").first.click()
    release(True)
    assert path.read_bytes()==original
    assert not errors,errors
    print("PASS home, classify, merge, toggle, archive, dependencies, delete, restore, dark/light")

fixture["isolated"](test)
