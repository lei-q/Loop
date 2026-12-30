"""Run against pnpm dev. Use real PipPanel, video, canvas and Feed with synthetic device sources."""
import os
import re
import sys
from playwright.sync_api import sync_playwright, expect

SDK = """
export class WebRtcSdk {
  static EVENTS = {CONNECTED:'connect', LOADED_SUCCESS:'load', ERROR:'error', STOP_CONNECT:'stop', LOADED_FAILURE:'failure'};
  handlers = {};
  constructor({mountedElement, connectConfig}) {
    this.id = connectConfig.roomId;
    this.video = document.createElement("video");
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.style.backgroundColor = "black";
    this.video.className = "webrtc-remote-view";
    mountedElement.append(this.video);
    window.players[this.id] = this;
  }
  on(event, fn) { (this.handlers[event] ??= []).push(fn); }
  emit(event) { this.handlers[event]?.forEach(f => f()); }
  init() { this.emit("connect"); }
  play() {
    const c = picture(this.id);
    if (!c.captureStream) {
      // The Windows WebKit test shell ships without media playback.
      Object.defineProperties(this.video, {
        videoWidth: {value:c.width}, videoHeight: {value:c.height},
        readyState: {value:4}, paused: {value:false}
      });
      this.emit("load");
      return;
    }
    this.video.srcObject = c.captureStream(15);
    this.timer = setInterval(() => c.getContext('2d').fillRect(0,0,1,1),100);
    this.video.play();
    this.emit("load");
  }
  destroy() { clearInterval(this.timer); this.video.remove(); }
  changeLevel() {}
  disableAudio() {}
  openIMEKeyboard() {}
  closeIMEKeyboard() {}
}
"""

STREAM = """
export class DeviceStream {
  constructor(id, preview, cb) {
    const c = picture(id);
    const frame = window.VideoFrame ? new VideoFrame(c, {timestamp:1}) :
      Object.assign(c, {displayWidth:c.width, displayHeight:c.height, close() {}});
    this.timer = setTimeout(() => cb.onFrame(frame), 35);
  }
  setPreview() {}
  close() { clearTimeout(this.timer); }
}
"""

PAGE = """
import { PipPanel } from '/src/loop/ui/Pip.tsx';
import { Screen } from '/src/loop/ui/Screen.tsx';
import { loop } from '/src/loop/api.ts';
import '/src/loop/loop.css';
window.players = {};
window.tickets = [];
window.picture = id => {
  const c = document.createElement('canvas');
  c.width=180; c.height=360;
  const g = c.getContext('2d');
  g.fillStyle = id === 'A' ? '#ec4200' : '#0080ce';
  g.fillRect(0,0,180,360);
  return c;
};
loop.cloudTicket = async roomId => { tickets.push(roomId); return {roomId}; };
const h = React.createElement;
const root = ReactDOM.createRoot(document.getElementById("root"));
window.show = (id, second=false, adb=false) => {
  const phone = {id, serial:id, cloud:adb ? null : id, name:'Phone '+id, region:'cn', quality:'hd'};
  const state = {phone, index:id==='A'?0:1, taken:false};
  root.render(h('div',{className:'loop',style:{display:'flex',height:'100%'}},
    h('div',{style:{width:380}},h(PipPanel,{mode:'embedded',state,act:()=>{}})),
    second && h('div',{className:'second phone',style:{width:200}},
      h('div',{className:'scr'},h(Screen,{serial:id,cloud:id}))),
    h('div',{className:'dock',style:{position:'relative',width:90,height:180}},h(Screen,{serial:'A',thumb:3000}))));
};
show('A');
"""


def main(url):
    with sync_playwright() as pw:
        browser = (pw.webkit.launch(executable_path=os.getenv("PLAYWRIGHT_WEBKIT_EXECUTABLE")) if "--webkit" in sys.argv else
                   pw.chromium.launch(channel="msedge" if sys.platform == "win32" else None))
        page = browser.new_page(viewport={"width": 800, "height": 760})
        page.set_default_timeout(8000)
        errors = []
        page.on("pageerror", lambda e: (errors.append(str(e)), print(e)))

        def entry(route):
            js = route.fetch().text()
            imports = re.findall(r'import \w+ from "[^"]+/react(?:-dom_client)?\.js[^"]*";', js)
            assert len(imports) == 2
            names = [line.split()[1] for line in imports]
            route.fulfill(content_type="text/javascript", body="".join(imports) +
                          f"const React={names[0]}, ReactDOM={names[1]};" + PAGE)

        page.route("**/src/main.tsx*", entry)
        page.route("**/src/lib/stream.ts*", lambda r: r.fulfill(content_type="text/javascript", body=STREAM))
        page.route("**/@vmaos_webrtc-sdk.js*", lambda r: r.fulfill(content_type="text/javascript", body=SDK))
        page.goto(url.rstrip("/") + "/?mock")
        scr = page.locator(".pip .scr")
        expect(scr).to_be_visible()
        page.evaluate("show('B')")
        page.wait_for_function("!!players.B")
        expect(scr).to_contain_text("连接云机")
        expect(scr.locator("canvas")).to_be_visible()
        page.evaluate("players.B.play()")
        expect(scr.locator(".scr-st")).to_have_count(0)
        page.evaluate("show('A')")
        page.wait_for_function("!!players.A")
        expect(scr).to_contain_text("连接云机")
        page.evaluate("players.A.play()")
        expect(scr.locator(".scr-st")).to_have_count(0)
        page.evaluate("show('A',true)")
        expect(page.locator(".second video")).to_be_visible()
        expect(scr).to_contain_text("仅预览")
        page.evaluate("show('A')")
        expect(scr.locator("video")).to_be_visible()
        for id in ["B", "A", "B", "A"]:
            page.evaluate("id=>show(id)", id)
            page.wait_for_function("id=>document.querySelector('.pip video')===players[id].video", arg=id)
            expect(scr.locator(".scr-st")).to_have_count(0)
        assert page.evaluate("tickets.length") == 2
        page.evaluate("players.A.emit('stop')")
        expect(scr).to_contain_text("云机断开")
        expect(scr.locator("canvas")).to_be_visible()
        scr.get_by_text("立即重连").click()
        page.wait_for_function("tickets.length===3 && players.A.video.isConnected")
        page.evaluate("players.A.play()")
        expect(scr.locator(".scr-st")).to_have_count(0)
        for id, rgb in [("A", [236, 66, 0]), ("B", [0, 128, 206]), ("A", [236, 66, 0])]:
            page.evaluate("id=>show(id,false,true)", id)
            page.wait_for_function("""rgb=>{
              const c=document.querySelector('.pip canvas');
              return c && rgb.every((x,i)=>Math.abs(x-c.getContext('2d').getImageData(2,2,1,1).data[i])<4)
            }""", arg=rgb)
            expect(scr.locator(".scr-st")).to_have_count(0)
        assert not errors, errors
        print("PASS rapid switch, first picture, ownership return, reconnect, ADB cached frames")
        browser.close()


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "http://localhost:1420")
