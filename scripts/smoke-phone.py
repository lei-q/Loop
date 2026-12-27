"""Exercise phone commands on synthetic local and Lens receipts, without a device."""
import json, runpy, sqlite3, time, uuid
from pathlib import Path
from playwright.sync_api import expect

fixture=runpy.run_path(str(Path(__file__).with_name("smoke-skills.py")))
out=fixture["out"]

def verify(p,url,root):
    errors=[]
    p.on("pageerror",lambda error:errors.append(str(error)))
    p.set_default_timeout(6000)
    def button(name):return p.get_by_role("button",name=name,exact=True)
    def click(name):button(name).click()
    def field(name):return p.get_by_label(name,exact=True)
    def shots(name):
        for w,v in [(390,"light"),(1440,"dark")]:
            p.set_viewport_size({"width":w,"height":960})
            p.emulate_media(color_scheme=v)
            assert p.evaluate("document.documentElement.scrollWidth<=innerWidth"), p.evaluate("document.documentElement.scrollWidth")
            p.screenshot(path=out/(name+"-"+v+".png"))
    p.goto(url+"/#phone")
    expect(p.get_by_text("暂无手机命令",exact=False)).to_be_visible()
    click("本机任务步骤")
    expect(p.get_by_text("本机任务库暂无步骤",exact=False)).to_be_visible()
    uid=str(uuid.uuid4())
    stamp=int(time.time()*1000)
    folder=root/"lens"
    folder.mkdir(exist_ok=True)
    with sqlite3.connect(root/"loop.db") as db:
        db.executescript("""CREATE TABLE run(id text,skill_id text);
            CREATE TABLE run_step(run_id text,seq int,at int,method text,action text,result text,ms int,reason text);
            INSERT INTO run VALUES('test','xhs.sample');""")
        db.execute("insert into run_step values('test',1,?,'auto',?,'fail',118,'控件没找到')",(stamp,json.dumps(dict(kind="sma",script="xhs/task/sample",text="private"))))
    db.close()
    head=dict(id=uid,at=stamp,method="engine",trace="sample",mode="deep",question="测试手机任务",events=[],links=[],calls=[])
    call=dict(id=uid,at=stamp,role="execution_decision",model="fixture",protocol="openai-completions",stop="stop",text="模型输出",status=200,input=300,output=100,ms=42,
        body=dict(messages=[]),parts=[],decisions=[dict(name="phone_task",id="a",args=dict(app="xhs"),status="returned")],tools=["phone_task","phone_screen"],chars=0)
    records=[head,dict(call=call)]
    actions=[("ActionRequested","act.tap"),("GuardDecided","allow"),("ActionExecuted","失败"),("ActionRequested","act.input"),("GuardDecided","block")]
    for i,(k,s) in enumerate(actions):records.append(dict(event=dict(name=k,status=s,at=stamp+i)))
    (folder/f"{stamp}-{uid}-deep.jsonl").write_text("".join(json.dumps(r)+"\n" for r in records),encoding="utf8")
    traj=root/"phone-engine/scope/trajectory/account/id/runs/sample"
    traj.mkdir(parents=True)
    payloads=[dict(primitive="act.tap",args=dict(x=150,y=373),target=dict(text="private")),dict(verdict="allow"),dict(ok=False,error="指定控件未找到",duration_ms=12,screen_changed=False),
              dict(primitive="act.input",args=dict(text="private")),dict(verdict="block",reason="policy")]
    rows=[dict(type=k,event_id=str(i),run_id="sample",payload=payloads[i],causation_id="0" if i<3 else "3") for i,(k,s) in enumerate(actions)]
    (traj/"events.jsonl").write_text("".join(json.dumps(r)+"\n" for r in rows),encoding="utf8")
    p.reload()
    expect(p.locator(".ph-step")).to_have_count(3)
    field("查找手机任务").fill("点击")
    expect(p.locator(".ph-step")).to_have_count(3)
    field("查找手机任务").fill("")
    click("只看异常 · 2")
    expect(p.locator(".ph-step")).to_have_count(2)
    p.locator(".ph-step summary").first.click()
    expect(p.locator(".ph-steps").first).to_contain_text("指定控件未找到")
    expect(p.locator(".ph")).not_to_contain_text("private")
    shots("phone-commands")
    field("搜索手机命令").fill("150")
    expect(p.locator(".ph-step")).to_have_count(1)
    p.locator(".ph-step summary").first.click()
    click("查看动作前的请求 · 第 1 次")
    expect(button("输出与执行")).to_have_attribute("aria-pressed","true")
    click("← 返回手机命令")
    expect(field("搜索手机命令")).to_have_value("150")
    click("本机任务步骤")
    expect(p.locator(".ph-step")).to_have_count(1)
    field("查找手机任务").fill("SMA")
    expect(p.locator(".ph-step")).to_contain_text("xhs/task/sample")
    p.locator(".ph-step summary").click()
    expect(p.locator(".ph-step")).to_contain_text("控件没找到")
    expect(p.locator(".ph")).not_to_contain_text("private")
    shots("phone-history")
    click("本机诊断 · Lens")
    p.locator(".ph-tools summary").click()
    field("搜索工具统计").fill("phone_task")
    p.locator(".ph-tools button").click()
    expect(button("输出与执行")).to_have_attribute("aria-pressed","true")
    click("← 返回工具统计")
    expect(field("搜索工具统计")).to_have_value("phone_task")
    p.get_by_role("button",name="查看手机命令",exact=False).first.click()
    expect(p.locator(".ph-step")).to_have_count(3)
    assert not errors,errors
    print("PASS empty, Lens, trajectory, failure, guard, local SMA, commands, filters, request return, tool statistics, dark/light narrow")
if __name__=="__main__":fixture["isolated"](verify)
