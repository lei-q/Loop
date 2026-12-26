import { getCurrentWindow } from "@tauri-apps/api/window";
import { LogicalSize } from "@tauri-apps/api/dpi";
import Creative from "../../spaces/creative";
import manifest from "../../spaces/creative/space.json";
import type { SpaceManifest, SpaceProps } from "../../spaces/sdk";
import { readerApi, channelName, readingArea } from "./creativeBridge";

const win = getCurrentWindow();
const area = readingArea();
let shown = false;
async function reveal() {
  if (shown) return;
  shown = true;
  await win.show();
  await win.setFocus();
}
// Never keep a window hidden waiting for a slow network or missing record.
const revealTimer = setTimeout(() => void reveal(), 240);
async function fitReader(width: number, height: number) {
  clearTimeout(revealTimer);
  try {
    const limit = await area;
    if (shown && ((await win.isFullscreen()) || (await win.isMaximized()))) return;
    await win.setSize(new LogicalSize(Math.min(limit.width, width), Math.min(limit.height, height)));
    await win.center();
  } catch (error) {
    console.warn("阅读窗口使用默认尺寸", error);
  } finally {
    await reveal();
  }
}
const channel = new BroadcastChannel(channelName);
function send(evidence: string, images: string[]) {
  return new Promise<void>((resolve, reject) => {
    const id = crypto.randomUUID();
    function done(message?: string) {
      clearTimeout(timer);
      channel.removeEventListener("message", receive);
      if (message) reject(Error(message));
      else resolve();
    }
    function receive({ data }: MessageEvent) {
      if (data.ack === id) done(data.error);
    }
    const timer = setTimeout(() => done("主窗口未响应，引用已保留，请重试。"), 15000);
    channel.addEventListener("message", receive);
    channel.postMessage({ type: "cite", id, evidence, images });
  });
}

const api = readerApi((message) => alert(message));
const creative: NonNullable<SpaceProps["creative"]> = {
  ...api,
  fitReader,
  readerId: Number(win.label.slice("reader-".length)),
  closeReader: () => void win.close(),
  fullscreen: async () => win.setFullscreen(!(await win.isFullscreen())),
  async items(action, id, value) {
    const rows = await api.items(action, id, value);
    if (action !== "list") channel.postMessage({ type: "changed" });
    return rows;
  },
  cite: send,
  discuss: (items) => void send(items.map((i) => [i.note, ...i.links].join("\n")).join("\n\n"), []).catch(alert),
  settings: () => {},
};

export function CreativeWindow() {
  const theme = localStorage.getItem("loop-theme") === "light" ? "light" : "dark";
  return (
    <div className={"loop " + theme}>
      <Creative
        manifest={manifest as SpaceManifest}
        revision={0}
        creative={creative}
        toast={(message) => alert(message)}
        refresh={() => {}}
      />
    </div>
  );
}
