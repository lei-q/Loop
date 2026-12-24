"""Exercise both directions without contacting real phones or a model."""
import sys
from playwright.sync_api import sync_playwright, expect

def check(page, url):
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(url.rstrip('/') + '/?mock')
    page.locator('.rail [title="对话"]').click()
    page.evaluate("""() => {
      if (!window.__mockEmit) throw Error("mock only")
      const host=window.__TAURI_INTERNALS__, invoke=host.invoke;
      window.calls=[];
      host.invoke=async(cmd,args)=>{
        if(cmd.startsWith('loop_transfer_')||cmd==='loop_chat') calls.push([cmd,args])
        return invoke(cmd,args)
      };
    }""")
    expect(page.locator('.bt')).not_to_contain_text('互传')
    page.get_by_title('添加附件').click()
    page.get_by_role('menuitem',name='手机相册').click()
    expect(page.locator('.fx-grid .fx-item')).to_have_count(2)
    expect(page.locator('.fx-grid img')).to_have_count(2)
    def drag(src,dst):
        b=src.bounding_box()
        page.mouse.move(b['x']+20,b['y']+30)
        page.mouse.down()
        page.mouse.move(b['x']+40,b['y']+60,steps=5)
        box=dst.bounding_box()
        page.mouse.move(box['x']+20,box['y']+10,steps=12)
        page.mouse.up()
    drag(page.locator('.fx-grid .fx-main').first,page.locator('.comp'))
    page.get_by_label('关闭文件').click()
    expect(page.locator('.comp .cchip')).to_contain_text('VID_1.mp4',timeout=15000)
    assert page.evaluate('calls[0][1].stage')
    assert page.evaluate('calls.length') == 1
    page.get_by_title('添加附件').click()
    page.get_by_role('menuitem',name='手机相册').click()
    drag(page.locator('.fx-grid .fx-main').last,page.locator('.file-strip span').last)
    page.wait_for_function("calls.some(([k])=>k==='loop_transfer_send')",timeout=16000)
    calls=page.evaluate('calls')
    assert calls[-1][1]['phoneId']!=calls[-2][1]['phoneId'],calls
    assert not any(c[0]=='loop_chat' for c in calls)
    page.locator('.fx-panel nav').get_by_text('收到').click()
    expect(page.locator('.fx-line')).to_have_count(3)
    page.locator('.fx-line .fx-main').first.click()
    page.locator('.fx-preview').get_by_text('收藏',exact=True).click()
    page.locator('.fx-preview').get_by_text('返回',exact=True).click()
    page.locator('.fx-panel nav').get_by_text('收藏').click()
    expect(page.locator('.fx-line')).to_have_count(1)
    page.get_by_role("button",name="配对个人设备").click()
    expect(page.get_by_text("配对新手机",exact=True)).to_be_visible()
    expect(page.locator(".fx-panel")).to_have_count(0)
    assert not errors,errors
    page.goto(url.rstrip('/') + '/mobile.html?mock')
    page.get_by_role("button",name="文件",exact=True).click()
    page.get_by_role("button",name="允许浏览 10 分钟").click()
    page.wait_for_function("window.__albumAction?.op==='shareOffer'")
    assert page.evaluate("!window.__albumAction.data.key && !window.__albumAction.data.data")
    page.get_by_role("button",name="停止共享").click()
    page.wait_for_function("window.__albumAction?.op==='shareStop'")
    page.locator(".m-files input").first.set_input_files({"name":"demo.mp4","mimeType":"video/mp4","buffer":b"x"*650000})
    expect(page.locator(".m-files")).to_contain_text("已发到 Loop",timeout=12000)
    page.get_by_role("button",name="对话",exact=True).click()
    page.get_by_role("button",name="新对话").click()
    page.locator("#mobile-chat-files").set_input_files({"name":"note.txt","mimeType":"text/plain","buffer":b"test"})
    expect(page.locator(".m-composer .pri")).to_be_enabled(timeout=10000)
    page.locator(".m-composer .pri").click()
    page.wait_for_function("window.__lastChat?.uploads[0]?.assetId")
    assert page.evaluate("!window.__lastChat.uploads[0].data")
    assert not errors,errors
    print('Album, draft, forwarding, inbox and mobile chunk upload passed')

if __name__=='__main__':
    with sync_playwright() as p:
        browser=p.chromium.launch()
        check(browser.new_page(viewport={'width':1440,'height':880}),sys.argv[1] if len(sys.argv)>1 else 'http://localhost:5173')
        browser.close()
