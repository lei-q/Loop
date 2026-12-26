"""Check the five routes and receipt states in the rendered desktop app with mock transport."""
from pathlib import Path
import os
import sys
from playwright.sync_api import sync_playwright, expect


def exercise(page, root, theme):
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(root.rstrip('/')+'/?mock')
    page.locator('.rail [title="文件"]').wait_for()
    assert page.evaluate('!!window.__mockEmit')
    page.set_default_timeout(5000)
    if theme == "light":
        page.locator('.theme-trigger').click()
    page.evaluate("""() => {
      const host=window.__TAURI_INTERNALS__, invoke=host.invoke;
      window.__mockDevices(["172.25.58.1:5555","172.25.58.4:5555"].map(serial=>({serial,online:true,state:"device"})));
      window.events=[];
      host.invoke=async(cmd,args)=>{
        if(cmd==='loop_chat'||cmd.startsWith("loop_transfer_")||cmd==="loop_exchange")events.push([cmd,args])
        if(cmd==="plugin:dialog|open"&&window.cancelled){window.cancelled=false;return null}
        if(cmd==="loop_phone_files"){
          if(window.failure)throw Error("手机连接中断");
          if(window.empty)return [];
          if(window.loading)await new Promise(r=>window.loaded=r);
        }
        if(cmd==="loop_exchange"&&args.op==="list"&&window.incoming)return [
           {id:"received",owner:"guest:preview",path:"/mock/封面.png",at:Date.now(),size:42,name:"这是一份很长很长的照片名称".repeat(4)+".png",status:"done",outgoing:false,from:"访客",done:42}];
        if(cmd==="loop_exchange"&&args.op==="open"&&window.qrError)throw Error("请连接局域网后再试");
        if(cmd==="loop_exchange"&&args.op==="thumbnail"&&window.gone)throw Error("文件被移动");
        if(cmd==="loop_workspace_media"&&window.gone)throw Error("文件被移动");
        return invoke(cmd,args)
      }
    }""")
    page.locator('.rail [title="文件"]').click()
    panel=page.locator('.fx-panel')
    def snap(state):
        assert panel.evaluate("el=>el.scrollWidth<=el.clientWidth+1"),state
        if os.getenv("LOOP_FILE_SCREENSHOTS"):
            dest=Path(os.environ["LOOP_FILE_SCREENSHOTS"])
            dest.mkdir(parents=True,exist_ok=True)
            panel.screenshot(path=str(dest/(theme+"-"+state+".png")),animations="disabled")
    def hit(label):
        panel.get_by_text(label,exact=True).first.click()
    def back():
        panel.get_by_label("返回上一级").click()
    def check_img(selector):
        page.wait_for_function("""s=>[...document.querySelectorAll(s)].some(i=>i.naturalWidth>0)""",arg=selector)
    expect(panel.locator(".fx-actions button")).to_have_count(5)
    expect(panel.locator(".fx-actions button").last).to_be_in_viewport()
    check_img(".fx-landing img")
    page.mouse.move(0,0)
    snap("home")
    panel.locator(".fx-landing button").first.click()
    check_img(".fx-preview .media-tile img")
    hit("返回")
    panel.locator(".fx-actions button").nth(1).hover()
    snap("hover")
    page.evaluate("window.cancelled=true")
    hit("电脑发到手机")
    expect(panel.locator(".fx-actions")).to_be_visible()
    hit("电脑发到手机")
    check_img(".fx-line img")
    expect(panel.get_by_text("请选择接收设备")).to_be_disabled()
    snap("disabled")
    panel.get_by_label("移除 上周数据.csv").click()
    panel.locator('.fx-targets [data-file-target="B"]').click()
    hit("扫码取走")
    check_img(".fx-scan .media-tile img")
    back()
    expect(panel.get_by_text("发送到 小鹿")).to_be_enabled()
    hit("发送到 小鹿")
    check_img(".fx-receipt img")
    assert page.evaluate("events.some(([k,v])=>k==='loop_transfer_send'&&v.phoneId==='B'&&v.files.length===1)")
    snap("history")
    back()
    expect(panel.get_by_text("已选 1 项")).to_be_visible()
    back()
    page.evaluate("window.loading=true")
    hit("从手机相册选素材")
    expect(panel.get_by_text("正在读取手机…")).to_be_visible()
    snap("loading")
    page.evaluate("window.loading=false;loaded()")
    check_img(".fx-grid img")
    hit("视频")
    panel.locator(".fx-zoom").first.focus()
    panel.locator(".fx-zoom").first.press("Enter")
    expect(panel.locator(".fx-album-zoom")).to_be_visible()
    page.keyboard.press("Escape")
    expect(panel.locator(".fx-album-zoom")).to_have_count(0)
    panel.locator(".fx-item .fx-main").first.click()
    check_img(".fx-chosen img")
    snap("selection")
    hit("下载到电脑")
    page.wait_for_function("events.some(([k,v])=>k==='loop_transfer_pull'&&!v.stage)")
    back()
    expect(panel.get_by_text("视频",exact=True).first).to_have_attribute("aria-pressed","true")
    expect(panel.locator(".fx-item[aria-selected=true]")).to_have_count(1)
    back()
    page.evaluate("window.failure=true")
    hit("手机传给手机")
    expect(panel.get_by_text("重新读取相册")).to_be_visible()
    snap("error")
    page.evaluate("window.failure=false;window.empty=true")
    hit("重新读取相册")
    expect(panel.get_by_text("这里没有文件")).to_be_visible()
    snap("empty")
    page.evaluate("window.empty=false")
    hit("刷新")
    panel.get_by_label("选择手机").select_option("B")
    expect(panel.locator(".fx-targets [data-file-target=B]")).to_have_count(0)
    panel.locator(".fx-grid .fx-main").first.click()
    panel.locator(".fx-targets [data-file-target=A]").click()
    snap("forward")
    hit("发送到 树语")
    page.wait_for_function("events.some(([k,v])=>k==='loop_transfer_send'&&v.phoneId==='A'&&v.files[0].endsWith('.mp4'))",timeout=18000)
    check_img(".xf.done .media-tile img")
    back()
    back()
    page.evaluate("window.qrError=true")
    hit("同一 Wi-Fi 扫码")
    expect(panel.get_by_text("重新生成")).to_be_visible()
    page.evaluate("window.qrError=false;window.incoming=true")
    hit("重新生成")
    check_img(".fx-received img")
    snap("received")
    hit("扫码取走本机文件")
    check_img(".fx-scan .media-tile img")
    back()
    assert page.evaluate("events.some(([k,v])=>k==='loop_exchange'&&v.op==='revoke')")
    hit("异地发到 Loop")
    expect(panel.get_by_text("配对移动版")).to_be_visible()
    expect(panel.get_by_text("设置飞书接收")).to_be_visible()
    snap("remote")
    page.evaluate("window.gone=true")
    hit("查看最近收到")
    expect(panel.get_by_text("无法预览").first).to_be_visible()
    snap("unavailable")
    panel.locator("input[placeholder]").fill("找不到的素材")
    hit("清除搜索")
    expect(panel.locator(".fx-line").first).to_be_visible()
    back()
    hit("异地发到 Loop")
    hit("设置飞书接收")
    expect(panel).to_have_count(0)
    expect(page.get_by_text("飞书收录",exact=True).first).to_be_visible()
    assert not page.evaluate("events.some(([k])=>k==='loop_chat')")
    page.goto(root.rstrip('/')+'/?mock&no-phones')
    page.locator('.rail [title="文件"]').click()
    hit("从手机相册选素材")
    expect(panel.get_by_text("还没有连接手机")).to_be_visible()
    expect(panel.get_by_text("接入 Android 手机")).to_be_visible()
    expect(panel.get_by_text("配对 iPhone 或其他设备")).to_be_visible()
    snap("no-phones")
    hit("临时使用，扫码接收")
    expect(panel.get_by_alt_text("局域网临时二维码")).to_be_visible()
    back()
    hit("电脑发到手机")
    expect(panel.get_by_text("配对接收设备")).to_be_visible()
    hit("扫码取走")
    expect(panel.get_by_text("扫码取走 2 个文件")).to_be_visible()
    assert not errors,errors
    print(theme,"all five file journeys passed")


if __name__=="__main__":
    with sync_playwright() as pw:
        b=pw.chromium.launch()
        for theme,width,height in [("light",1440,900),("dark",390,700)]:
            p=b.new_page(viewport={"width":width,"height":height})
            exercise(p,sys.argv[1] if len(sys.argv)>1 else "http://localhost:5173",theme)
            p.close()
        b.close()
