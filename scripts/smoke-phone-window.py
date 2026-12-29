"""Phone window layout with synthetic video frames, real hub, controls and mock phone state."""
import sys
from urllib.parse import urlparse
from playwright.sync_api import expect, sync_playwright


STREAM = """
const feeds = new Set();
window.rotateFrame = (w, h) => { for (const feed of feeds) feed.send(w, h); };
export class DeviceStream {
  constructor(serial, preview, cb) {
    this.cb = cb;
    feeds.add(this);
    setTimeout(() => this.send(360, 640), 50);
  }
  send(w, h) {
    if (!feeds.has(this)) return;
    const canvas = document.createElement('canvas');
    canvas.width=w; canvas.height=h;
    const g = canvas.getContext('2d');
    g.fillStyle='#354364'; g.fillRect(0,0,w,h);
    g.fillStyle='#fafafa'; g.fillRect(w*.35,h-9,w*.3,3);
    this.cb.onFrame(new VideoFrame(canvas, {timestamp:performance.now()*1000}));
  }
  setPreview() {}
  close() { feeds.delete(this); }
}
"""


def check_frame(p, ratio, floating=True):
    p.wait_for_function("""ratio=>{
      const screen=document.querySelector('.pip .scr');
      return screen && Math.abs(screen.clientWidth/screen.clientHeight-ratio)<.01;
    }""", arg=ratio)
    p.wait_for_function("""floating=>{
      const pip=document.querySelector('.pip'), bottom=sel=>pip.querySelector(sel).getBoundingClientRect().bottom;
      return !floating || Math.abs(pip.getBoundingClientRect().bottom-bottom('.ft')-12)<=1.1
    }""", arg=floating)
    result = p.locator(".pip").evaluate("""pip=>{
      const box=s=>pip.querySelector(s).getBoundingClientRect(), ft=box('.ft');
      const buttons=[...pip.querySelectorAll('.ft button, .ft .tool span')];
      return {gap:ft.top-box('.phone').bottom, height:pip.clientHeight, width:pip.clientWidth,
        screen:box('.scr').width, overflow:buttons.filter(b=>b.scrollWidth>b.clientWidth+1 ||
          b.scrollHeight>b.clientHeight+1 || b.getBoundingClientRect().bottom>innerHeight+1).map(b=>b.innerText)};
    }""")
    assert abs(result['gap'] - 10) < 1 and not result['overflow'], result
    return result


def run(p, base, width, theme):
    p.set_default_timeout(6000)
    errors = []
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.emulate_media(reduced_motion="reduce")
    p.route("**/src/lib/stream.ts*", lambda r: r.fulfill(content_type="text/javascript", body=STREAM))
    p.add_init_script("""
      localStorage.setItem('loop-theme', 'THEME');
      localStorage.setItem('loop.desktop.layout.phone', JSON.stringify({
        width:WIDTH, height:1040, x:500,y:32,side:null,pinned:true,
        area:{name:'preview',width:1600,height:1200,scale:1,x:0,y:0}
      }));
    """.replace("WIDTH", str(width)).replace("THEME", theme))
    p.goto(base + "/?mock&sma=ready")
    p.locator(".tb-tools [title^='展开手机']").click()
    p.locator(".dock .ph").first.click()
    pip = p.locator(".pip")
    button = lambda label: pip.get_by_role("button", name=label, exact=True)
    expect(pip.locator(".scr canvas")).to_be_visible()
    watch = check_frame(p, 9/16)
    assert watch["width"] == width
    button("接管").click()
    expect(button("交还给 Loop")).to_be_enabled()
    expect(pip.get_by_text("接管中", exact=True)).to_be_visible()
    taken = check_frame(p, 9/16)
    assert abs(watch["screen"]-taken["screen"]) <= 1
    if width == 416:
        assert watch["height"] < 845 and taken["height"] < 900, (watch, taken)
    expect(pip).not_to_contain_text("右键返回")
    expect(button("操作说明")).to_have_attribute("aria-expanded", "false")
    button("操作说明").click()
    help_box = pip.get_by_role("dialog", name="操作说明")
    expect(help_box).to_contain_text("右键返回")
    expect(help_box).to_contain_text("Ctrl V")
    expect(help_box).to_contain_text("Ctrl C")
    assert check_frame(p, 9/16) == taken
    p.keyboard.press("Escape")
    expect(help_box).to_have_count(0)
    expect(button("交还给 Loop")).to_be_visible()
    button("操作说明").click()
    button("关闭说明").click()
    p.evaluate("rotateFrame(640,360)")
    horizontal = check_frame(p, 16/9)
    assert horizontal["width"] == width and horizontal["height"] < taken["height"]
    p.evaluate("rotateFrame(360,640)")
    assert check_frame(p, 9/16) == taken
    p.set_viewport_size({"width":1440,"height":720})
    p.evaluate("rotateFrame(360,800)")
    # The narrower first pass wraps the controls. Wait for the new footer to
    # be measured as well, then check both the minimum width and spare space.
    p.wait_for_function("document.querySelector('.pip').clientWidth === 256")
    short = check_frame(p, 9/20)
    assert short["height"] <= 720 and short["width"] - short["screen"] < 50, short
    p.set_viewport_size({"width":1600,"height":1200})
    p.evaluate("rotateFrame(360,640)")
    p.wait_for_function("width=>document.querySelector('.pip').clientWidth === width", arg=width)
    assert check_frame(p, 9/16) == taken
    button("交还给 Loop").click()
    expect(button("接管")).to_be_visible()
    expect(button("操作说明")).to_have_count(0)
    assert check_frame(p, 9/16) == watch
    button("侧边查看").click()
    expect(p.locator(".pip.embedded")).to_be_visible()
    button("接管").click()
    button("操作说明").click()
    p.keyboard.press("Escape")
    expect(help_box).to_have_count(0)
    button("交还给 Loop").click()
    button("独立窗口").click()
    expect(p.locator(".pip.preview")).to_be_visible()
    assert check_frame(p, 9/16)["width"] == width
    pip.locator(".pip-close").click()
    expect(pip).to_have_count(0)
    p.goto(base + "/?mock&sma=ready&lost=A")
    if not p.locator(".dock .ph").count():
        p.locator(".tb-tools [title^='展开手机']").click()
    p.locator(".dock .ph").first.click()
    expect(pip.locator(".waitback")).to_contain_text("90 秒")
    expect(button("排查")).to_be_visible()
    expect(pip).not_to_contain_text("空闲")
    assert not errors, errors
    print("PASS", theme, width, "watch/taken/landscape", watch["height"], taken["height"], horizontal["height"])


if __name__ == "__main__":
    base = sys.argv[1].rstrip("/")
    assert urlparse(base).hostname in ("localhost", "127.0.0.1")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        for width, theme in [(416, "dark"), (332, "light"), (304, "dark"), (256, "light")]:
            page = browser.new_page(viewport={"width":1600, "height":1200})
            run(page, base, width, theme)
            page.close()
        browser.close()
