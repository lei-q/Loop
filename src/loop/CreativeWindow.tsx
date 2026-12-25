import { getCurrentWindow } from "@tauri-apps/api/window";
import Creative from "../../spaces/creative";
import manifest from "../../spaces/creative/space.json";
import type { SpaceManifest, SpaceProps } from "../../spaces/sdk";
import { readerApi, channelName } from "./creativeBridge";

const win = getCurrentWindow();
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
