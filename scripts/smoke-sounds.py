"""Run against the Vite preview and built-in mock only. Capture decoded Web Audio playback."""
import sys
from playwright.sync_api import expect, sync_playwright


def run(page, url):
    errors = []
    page.on("pageerror", lambda e: (errors.append(str(e)), print(e.stack)))
    page.set_default_timeout(6000)
    page.add_init_script("""(() => {
      window.plays = [];
      const connect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function(...args) {
        this.target = args[0];
        return connect.apply(this, args);
      };
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function(...args) {
        const data = this.buffer.getChannelData(0);
        plays.push([Math.round(this.buffer.duration*1000), this.target.gain.value,
                    this.target.target.gain.value, data.some(x=>x!==0)]);
        return start.apply(this,args);
      };
    })()""")
    page.goto(url.rstrip("/") + "/?mock")
    page.locator(".rail").wait_for()
    assert page.evaluate("!!window.__mockEmit")
    rail = lambda title: page.locator('.rail [title="'+title+'"]').first.click()
    switch = lambda name: page.get_by_role("switch", name=name, exact=True)
    button = lambda name: page.get_by_role("button", name=name, exact=True)
    rail("设置")
    button("提示音").click()
    rows = page.locator(".sound-row")
    expect(rows).to_have_count(16)
    expect(page.locator('.sound-row [aria-checked=true]')).to_have_count(12)
    assert not page.evaluate("plays.length")
    for width,height in [(1280,800),(1850,800),(1280,1150),(1800,1200),(900,800),(1280,800)]:
        page.set_viewport_size(dict(width=width,height=height))
        assert rows.evaluate_all("rs => rs.every(r=>r.scrollWidth<=r.clientWidth+1)")
    button("连播 9 种声音").click()
    page.wait_for_function("plays.length===9", timeout=13000)
    assert page.evaluate("plays.map(r=>r[0])")==[100,800,220,170,420,170,820,330,410]
    assert page.evaluate("plays.every(r=>r[3])")
    button("停止试听").click()
    volume=page.get_by_label("提示音音量")
    volume.press("Home")
    expect(button("试听回复完成")).to_be_disabled()
    volume.press("End")
    switch("回复完成").click()
    page.get_by_label("回复完成的提示音").select_option("alert")
    page.wait_for_function("plays.at(-1)[0]===270")
    rail("今天")
    rail("设置")
    expect(switch("回复完成")).to_have_attribute("aria-checked","false")
    page.reload()
    page.locator(".rail").wait_for()
    rail("设置")
    expect(page.get_by_label("回复完成的提示音")).to_have_value("alert")
    expect(volume).to_have_value("100")
    button("恢复推荐").click()
    expect(page.get_by_label("回复完成的提示音")).to_have_value("bloom")
    button("撤销恢复").click()
    expect(switch("回复完成")).to_have_attribute("aria-checked","false")
    button("恢复推荐").click()
    page.route("**/sounds/error.wav", lambda route:route.abort(), times=1)
    page.get_by_label("任务失败的提示音").select_option("error")
    expect(page.locator(".sound-info")).to_contain_text("播放失败")
    button("试听任务失败").click()
    page.wait_for_function("plays.at(-1)?.[0]===220")
    button("恢复推荐").click()
    page.evaluate("""() => {
      const host=window.__TAURI_INTERNALS__, invoke=host.invoke;
      window.emit=(event,payload)=>window.__mockEmit("loop://"+event,payload);
      window.historyEvents=[];
      host.invoke=async (cmd,args)=>{
        if(cmd==="loop_device_events"){
          const items=historyEvents.filter(e=>e.seq>(args.since||0));
          return {items:items.slice(0,50),next:items.slice(0,50).at(-1)?.seq||args.since||0,more:items.length>50};
        }
        return invoke(cmd,args);
      };
      window.plays=[];
    }""")
    switch("开启提示音").click()
    simulate=page.get_by_label("模拟提醒")
    simulate.select_option("0")
    expect(page.locator(".sound-info")).to_contain_text("静音")
    page.evaluate("emit('computer-task',{id:'muted',status:'failed'})")
    page.wait_for_timeout(300)
    assert not page.evaluate("plays.length")
    switch("开启提示音").click()
    for i, duration in enumerate([800,800,420,420,820]):
        simulate.select_option(str(i))
        page.wait_for_function("plays.length==="+str(i+1))
        assert page.evaluate("plays.at(-1)[0]")==duration
    assert page.evaluate("Math.abs(plays[0][1]-.4)<.001 && plays[1][1]===1")
    page.get_by_label("批量任务全部结束的提示音").select_option("chime")
    page.wait_for_function("plays.at(-1)?.[0]===410")
    page.evaluate("""() => {
      plays=[];
      const done=Array.from({length:20},(_,i)=>({kind:'done',runId:'run-'+i}));
      emit("changed",done);
      emit("changed",done);
    }""")
    page.wait_for_function("plays.length===1")
    assert page.evaluate("plays[0][0]") == 410
    page.evaluate("""() => {
      emit("computer-task",{id:"c",threadId:"t",status:"done"});
      emit("web-task",{id:"web",status:"failed",revision:1});
      emit("errand",{id:"e",phoneId:"p",status:"need_you"});
    }""")
    page.wait_for_timeout(500)
    assert page.evaluate("plays.map(p=>p[0])")==[410,820]
    page.wait_for_timeout(500)
    page.evaluate("""() => {
      historyEvents=Array.from({length:51},(_,i)=>({seq:i+1,kind:i===50?'business.lead':'comment.new',
        at:Date.now(),objectId:'msg'+i,phoneId:'p'}));
      emit("changed",[]);
    }""")
    page.wait_for_function("plays.length===3")
    assert page.evaluate("plays[2][0]") == 410
    page.wait_for_timeout(950)
    page.evaluate("""emit('transfer',{id:'a',direction:'up',status:'done',name:'file.jpg',
      localPath:'/mock/file.jpg',remotePath:'/sdcard/file.jpg',phoneName:'模拟设备',
      size:10,phoneId:'A',done:10,batch:'files',createdAt:Date.now(),endedAt:Date.now()})""")
    page.wait_for_function("plays.length===4")
    assert page.evaluate("plays[3][0]") == 330
    rail("对话")
    page.wait_for_timeout(1000)
    page.evaluate("plays=[]")
    composer=page.locator("[data-loop-composer]").first
    composer.fill("帮我总结今天的安排")
    composer.press("Enter")
    page.wait_for_function("plays.length>=2")
    assert page.evaluate("plays.map(r=>r[0])")==[100,800]
    assert page.evaluate("Math.abs(plays[1][1]-.4)<.001 && Math.abs(plays[1][2]-.55)<.001")
    page.wait_for_timeout(950)
    composer.fill("明天有哪些安排")
    composer.press("Enter")
    rail("设置")
    page.wait_for_function("plays.length>=4")
    assert page.evaluate("plays[3][0]===800 && plays[3][1]===1")
    button("恢复推荐").click()
    for label in ["任务开始", "手机连接成功", "手机连接恢复", "收到新素材"]:
        switch(label).click()
    page.evaluate("""() => {
      window.deviceEvent = kind => {
        const seq = historyEvents.length + 1;
        historyEvents.push({seq, kind, at:Date.now(), objectId:'e'+seq, phoneId:'test'});
        emit('changed',[]);
      };
    }""")
    for event, duration in [
        ("emit('approval',{id:'q',kind:'computer-question',questions:[{id:'q',question:'模拟提问'}]})",220),
        ("emit('approval',{id:'q',closed:true}); emit('approval',{id:'a',level:'exec',server:'mock',tool:'test'})",220),
        ("emit('approval',{id:'a',closed:true}); emit('changed',[{kind:'start',runId:'r'}])",170),
        ("emit('computer-task',{id:'c1',status:'done'})",420),
        ("emit('errand',{id:'e1',status:'failed',phoneId:'test'})",170),
        ("deviceEvent('device.connected')",330),
        ("deviceEvent('device.disconnected')",170),
        ("deviceEvent('device.connected')",330),
        ("deviceEvent('device.mismatch')",820),
        ("deviceEvent('material.received')",220),
    ]:
        page.wait_for_timeout(900)
        page.evaluate("plays=[]; "+event)
        page.wait_for_function("plays.length>0")
        assert page.evaluate("plays.map(r=>r[0])")==[duration], event
    page.evaluate("""() => {
      plays=[];
      const host = window.__TAURI_INTERNALS__, invoke=host.invoke;
      host.invoke=async (cmd,args)=>{
        const result=await invoke(cmd,args);
        if(cmd==="loop_chat")result.replyStatus="stopped";
        return result;
      };
    }""")
    rail("对话")
    composer.fill("模拟中止的对话")
    composer.press("Enter")
    page.wait_for_timeout(1200)
    assert page.evaluate("plays.every(r=>r[0]===100)")
    assert not errors, errors
    print("PASS sound settings, playback, volume, recovery, event priority, pagination and chat")


if __name__ == "__main__":
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge")
        run(browser.new_page(), sys.argv[1] if len(sys.argv)>1 else "http://localhost:5173")
        browser.close()
