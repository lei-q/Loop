"""Pass the echo_hand_lib Rust test executable. No LAN or external network required."""
import subprocess
import sys
from playwright.sync_api import sync_playwright, expect

def read_url(child, prefix):
    for line in child.stdout:
        if prefix in line:
            return line.split(prefix)[1].strip()
    raise RuntimeError("guest test exited before " + prefix)

with subprocess.Popen([sys.argv[1], "browser_guest_loopback", "--ignored", "--nocapture"],
                      stdout=subprocess.PIPE, text=True, encoding="utf-8") as proc:
    with sync_playwright() as playwright:
        browser = playwright.webkit.launch()
        page = browser.new_page(viewport={"width":390,"height":810})
        page.goto(read_url(proc,"UPLOAD "))
        expect(page.locator("section")).to_be_visible()
        payload = bytes([42])*640000
        page.locator('input').last.set_input_files({"name":"测试.bin","mimeType":"application/octet-stream","buffer":payload})
        expect(page.locator('main')).to_contain_text("Loop 已收到")
        page.goto(read_url(proc,"IMAGE "))
        expect(page.locator("#dest")).to_have_text("发送到 Loop 收件箱")
        import base64
        image = page.evaluate("document.createElement('canvas').toDataURL().split(',')[1]")
        page.locator('input').first.set_input_files({"name":"封面.png","mimeType":"image/png","buffer":base64.b64decode(image)})
        expect(page.locator('main')).to_contain_text("Loop 已收到")
        expect(page.locator('article img')).to_have_js_property("naturalWidth",300)
        page.goto(read_url(proc,"DOWNLOAD "))
        expect(page.locator('a img')).to_have_js_property("naturalWidth",48)
        with page.expect_download() as result:
            page.get_by_text("测试.bin").click()
        assert result.value.path().read_bytes() == payload
        browser.close()
    assert proc.wait(timeout=20)==0
    print("Guest browser upload and download passed")
