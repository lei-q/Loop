"""Only synthetic devices. Distinguish a copy staged on Loop from delivery to a second device."""
import sys
import os
from playwright.sync_api import sync_playwright, expect


def check(page, url):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(7000)
    page.goto(url.rstrip("/") + "/?mock")
    page.locator('.rail [title="文件"]').wait_for()
    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("mock required")
      const host=window.__TAURI_INTERNALS__, invoke=host.invoke;
      window.live=false; window.sent=[]; window.rows=[];
      host.invoke=async(cmd,a)=>{
        if(cmd==="loop_paired_devices")return [{id:"me",name:"我的手机"}]
        if(cmd==="list_devices")return [{serial:"172.25.58.1:5555",online:true,state:"device"},{serial:"172.25.58.4:5555",online:false,state:"unauthorized"}]
        if(cmd==="loop_exchange"){
          if(a.op==="online")return live?["me"]:[];
          if(a.op==="list")return rows.map(j=>({...j}));
          if(a.op==="send"){
            sent.push("send");
            if(!live)throw Error("接收设备已离线");
            const job={id:"x"+sent.length,owner:"me",from:"我的手机",name:"样片.jpg",size:143766,done:0,
              status:"waiting",outgoing:true,at:Date.now(),path:a.data.paths[0]};
            rows.unshift(job);
            return [job]
          }
          if(a.op==="cancel"){rows.find(j=>j.id===a.data.id).status="cancelled";return}
        }
        if(cmd==="loop_transfer_pull")sent.push("pull")
        if(cmd==="loop_transfer_send")throw Error("offline ADB phone selected")
        return invoke(cmd,a)
      }
    }""")
    page.locator('.rail [title="文件"]').click()
    a=page.locator(".fx-panel")
    a.get_by_text("手机传给手机",exact=True).click()
    expect(a.locator(".fx-single")).to_contain_text("已配对，当前不可接收")
    expect(a.locator(".fx-targets button")).to_have_count(0)
    expect(a.locator(".fx-grid")).to_have_count(0)
    assert not page.evaluate("sent.length")
    if os.getenv("LOOP_FILE_SCREENSHOTS"):
        a.screenshot(path=os.path.join(os.environ["LOOP_FILE_SCREENSHOTS"],"one-connected.png"))
    a.get_by_text("从这台手机选素材到电脑或对话",exact=True).click()
    a.locator(".fx-grid .fx-main").last.click()
    expect(a.get_by_text("下载到电脑",exact=True)).to_be_visible()
    expect(a.get_by_text("加入对话",exact=True)).to_be_visible()
    expect(a.locator(".fx-targets button")).to_have_count(0)
    assert not page.evaluate("sent.length")
    a.get_by_label("返回上一级").click()
    a.get_by_text("手机传给手机",exact=True).click()
    destination=a.locator(".fx-targets button")
    send=a.get_by_text("发送到 我的手机 · 移动版",exact=True)
    page.evaluate("live=true")
    expect(destination).to_have_count(1,timeout=6000)
    expect(destination).to_have_attribute("aria-pressed","false")
    a.locator(".fx-grid .fx-main").last.click()
    destination.click()
    # Disconnect immediately before submission. Even the initial phone pull must be blocked.
    send.evaluate("el=>{window.live=false;el.click()}")
    expect(a.locator("footer [role=alert]")).to_be_visible()
    assert not page.evaluate("sent.length")
    expect(a.locator(".fx-single")).to_be_visible(timeout=6000)
    page.evaluate("live=true")
    expect(destination).to_have_attribute("aria-pressed","false",timeout=6000)
    expect(a.locator('.fx-grid [aria-selected=true]')).to_have_count(1)
    dialogs = []
    def confirm(dialog):
        dialogs.append(dialog.message)
        if len(dialogs)==1:
            dialog.dismiss()
        else:
            dialog.accept()
    page.on("dialog",confirm)
    destination.click()
    send.click()
    expect(destination).to_have_attribute("aria-pressed","false")
    assert len(dialogs)==1 and "不同的设备" in dialogs[0]
    assert not page.evaluate("sent.length")
    destination.click()
    send.click()
    expect(a.locator(".fx-result")).to_contain_text("已确认送达 0 / 1")
    expect(a.locator(".fx-line")).to_contain_text("等待对方",timeout=15000)
    expect(a.locator(".xf.done").first).to_contain_text("Loop 已收到")
    expect(a.locator(".fx-result")).to_contain_text("已确认送达 0 / 1")
    a.locator(".fx-line").get_by_text("取消",exact=True).click()
    expect(a.locator(".fx-result")).to_contain_text("已取消，未确认送达")
    expect(a.locator(".fx-line").first).to_contain_text("已取消，未确认送达")
    expect(a.locator(".fx-result")).not_to_contain_text("已全部送达")
    if os.getenv("LOOP_FILE_SCREENSHOTS"):
        a.screenshot(path=os.path.join(os.environ["LOOP_FILE_SCREENSHOTS"],"cancelled.png"))
    a.get_by_label("返回上一级").click()
    expect(destination).to_have_attribute("aria-pressed","false")
    expect(a.locator('.fx-grid [aria-selected=true]')).to_have_count(1)
    destination.click()
    send.click()
    page.wait_for_function("rows.length===2",timeout=15000)
    page.evaluate("rows[0].done=rows[0].size; rows[0].status='running'")
    expect(a.locator(".fx-line").first).to_contain_text("等待手机确认保存")
    expect(a.locator(".fx-result")).to_contain_text("已确认送达 0 / 1")
    page.evaluate("rows[0].status='done'")
    expect(a.locator(".fx-result")).to_contain_text("已全部送达")
    expect(a.locator(".fx-line").first).to_contain_text("手机已确认保存")
    assert page.evaluate("sent")==["pull","send","pull","send"]
    assert not errors,errors
    print("Single phone, inactive pairing, disconnect, cancellation and receiver acknowledgement passed")


if __name__=="__main__":
    with sync_playwright() as p:
        browser=p.chromium.launch()
        check(browser.new_page(viewport={"width":1260,"height":790}),sys.argv[1])
        browser.close()
