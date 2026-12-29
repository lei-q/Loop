"""WebKit regression test. Simulate a 1x external display right of a 2x Mac panel."""
import sys
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright, expect


HOST = """
Object.defineProperty(navigator, "platform", {value:"MacIntel"});
window.isTauri = true;
const win = {label:"phone-pip-test"};
const monitor = (name,x,w,h,s) => {
  const position={x:x*s,y:0}, size={width:w*s,height:h*s};
  return {name,position,size,scaleFactor:s,workArea:{position,size}};
};
const primary=monitor("Retina",0,1440,900,2);
const external=monitor("External",1440,1920,1080,1);
const listeners={}, callbacks=[];
const phone={phone:{id:"test",serial:"test",name:"Test",region:"cn"},index:0,theme:"light",taken:false};
window.frameLog={};
window.cursorReads=0;
window.nativeDrags=0;
addEventListener("dragstart",e=>{if(!e.defaultPrevented)nativeDrags++});
let cursor={};
addEventListener("pointermove",e=>{
  cursor={x:2*(frameLog.x+e.clientX), y:2*(frameLog.y+e.clientY)};
});
localStorage.setItem("loop.desktop.layout.phone",JSON.stringify({
  x:3104,y:440,width:256,height:640,side:"right",pinned:true,
  area:{name:"External",scale:1,x:1440,y:0,width:1920,height:1080}
}));
window.__TAURI_INTERNALS__={
  metadata:{currentWindow:win,currentWebview:win},
  transformCallback:fn=>callbacks.push(fn)-1,
  invoke:async(cmd,args={})=>{
    if(cmd==="plugin:event|listen")return listeners[args.event]=args.handler;
    if(cmd==="plugin:event|emit_to" && args.payload.type==="ready"){
      callbacks[listeners["loop://surface-state"]]({payload:{...phone,reveal:1}});
    }
    if(cmd==="plugin:window|current_monitor")return external;
    if(cmd==="plugin:window|available_monitors")return [primary,external];
    if(cmd==="plugin:window|cursor_position"){cursorReads++;return cursor;}
    if(cmd==="plugin:window|set_position" || cmd==="plugin:window|set_size"){
      const v=JSON.parse(JSON.stringify(args.value));
      if(!v.Logical) throw Error("Expected AppKit points");
      Object.assign(frameLog,v.Logical);
    }
  }
};
"""


def run(p, url):
    errors = []
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.set_default_timeout(5000)
    p.add_init_script(HOST)
    p.goto(url.rstrip("/") + "/", timeout=20000)
    p.locator(".pip-id").wait_for(timeout=15000)
    p.mouse.move(100, 30)
    p.wait_for_timeout(300)

    def frame():
        return p.evaluate("window.frameLog")

    def drag(selector, dx, dy):
        target = p.locator(selector)
        target.hover()
        r = target.bounding_box()
        p.mouse.down()
        p.mouse.move(r["x"]+r["width"]/2+dx, r["y"]+r["height"]/2+dy, steps=5)
        p.mouse.up()
        p.wait_for_timeout(100)

    # The native host reports AppKit points. The test viewport stays 256 wide
    # so the actual header and two rows of buttons are constant during drag.
    p.evaluate("""async () => {
      const {applyShape} = await import('/src/lib/hub.ts');
      applyShape(document.querySelector('.pip .scr'), 1080, 1920);
    }""")
    p.wait_for_function("window.frameLog.height < 600")
    initial = frame()
    assert initial["x"] == 3104 and initial["width"] == 256, initial
    assert 575 <= initial["height"] <= 590 and initial["y"] + initial["height"] <= 1080, initial
    drag(".pip-id", -65, -75)
    moved = frame()
    assert abs(moved["x"]-3039) <= 1 and abs(moved["y"]-initial["y"]+75) <= 1, moved
    for _ in range(2):
        drag("[data-resize=nw]", -40, -100)
        large = frame()
        assert large["width"] > moved["width"], large
        assert abs(large["height"]-moved["height"]-(large["width"]-moved["width"])*16/9) <= 1
        assert large["x"]+large["width"] == moved["x"]+moved["width"], large
        assert large["y"]+large["height"] == moved["y"]+moved["height"], large
        drag("[data-resize=nw]", 40, 100)
        assert frame() == moved, frame()
    p.locator(".pip-id").dblclick()
    expect(p.locator(".pip")).to_be_visible()
    assert frame()["width"] == 332 and abs(frame()["height"]-initial["height"]-76*16/9) <= 1, frame()
    # Headless WebKit reports zero screen coordinates. Now simulate a real
    # window following the mouse, where client coordinates remain stationary.
    p.evaluate("""() => {
      for (const type of ["pointerdown","pointermove","pointerup"]) {
        window.addEventListener(type, e => {
          Object.defineProperties(e,{
            screenX:{value:3000+e.clientX},screenY:{value:200+e.clientY},
            clientX:{value:125},clientY:{value:240},
          });
        },true);
      }
    }""")
    before = frame()
    drag(".phone-fit", -200, -70)
    assert abs(frame()["x"]-before["x"]+200) <= 1, frame()
    assert abs(frame()["y"]-before["y"]+70) <= 1, frame()
    drag(".pip-id", 500, -40)
    expect(p.locator(".surface-tab")).to_be_visible()
    assert frame()["width"] == 18, frame()
    p.locator(".surface-tab").click()
    expect(p.locator(".pip")).to_be_visible()
    assert frame()["width"] == 332, frame()
    docked = frame()
    drag(".pip-id", -2100, -100)
    assert abs(frame()["x"]-docked["x"]+2100) <= 1 and frame()["width"] == 332, frame()
    assert p.evaluate("JSON.parse(localStorage.getItem('loop.desktop.layout.phone')).area.name") == "Retina"
    drag("[data-resize=w]", 20, 0)
    assert frame()["width"] == 312 and abs(frame()["height"]-initial["height"]-56*16/9) <= 1, frame()
    assert p.evaluate("nativeDrags") == 0
    assert p.evaluate("cursorReads") == 0
    assert not errors, errors
    print("PASS WebKit phone move, grow, shrink and restore")


if __name__ == "__main__":
    base = sys.argv[1]
    assert urlparse(base).hostname in ("localhost", "127.0.0.1")
    with sync_playwright() as pw:
        browser = pw.webkit.launch()
        run(browser.new_page(viewport={"width": 256, "height": 640}), base)
        browser.close()
