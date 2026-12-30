import { useEffect, useRef } from "react";
import { convertFileSrc, isTauri } from "@tauri-apps/api/core";
import { currentMonitor, getCurrentWindow } from "@tauri-apps/api/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { SpaceProps } from "../../spaces/sdk";
import type { Ctx } from "./LoopApp";
import { invoke } from "./transport";
import { changeDraft } from "./ui/fileDraft";
import { documentFrame } from "./windowFrame";

type Api = NonNullable<SpaceProps["creative"]>;
export function readerApi(toast: SpaceProps["toast"]): Pick<Api, "video" | "read" | "photo" | "translate" | "items" | "open"> {
  return {
    async video<T>(request: {action:string; [key:string]:unknown}) {
      const result = await invoke<T>("creative_video", {request});
      if (request.action === "detail" && result && typeof result === "object" && "path" in result && typeof result.path === "string") {
        if(isTauri()) result.path = convertFileSrc(result.path);
      }
      return result;
    },
    read: (id, index, refresh) => invoke("creative_read", { id, index, refresh }),
    photo: (id, index, slot) => invoke("creative_photo", { id, index, slot }),
    translate: (id, parts) => invoke("creative_translate", { id, parts }),
    items: (action, id, value) => invoke("creative_items", { action, id, value }),
    open(url, failed) {
      if (/^https?:\/\//i.test(url)) openUrl(url).catch(failed ?? (() => toast("无法打开链接", true)));
    },
  };
}

export async function readingArea() {
  const monitor = await currentMonitor().catch(() => null);
  const width = monitor ? monitor.workArea.size.width / monitor.scaleFactor : screen.availWidth;
  const height = monitor ? monitor.workArea.size.height / monitor.scaleFactor : screen.availHeight;
  return { width: Math.min(788, Math.floor(width - 40)), height: Math.floor(height - 80) };
}

const opening = new Map<number, Promise<boolean>>();
export function openReader(id: number) {
  const pending = opening.get(id);
  if (pending) return pending;
  const request = createReader(id).finally(() => opening.delete(id));
  opening.set(id, request);
  return request;
}

async function createReader(id: number) {
  if (!isTauri() || !window.BroadcastChannel) return false;
  try {
    const label = "reader-" + id;
    const [active, area] = await Promise.all([WebviewWindow.getByLabel(label), readingArea()]);
    if (active) {
      await active.unminimize();
      await active.setFocus();
      return true;
    }
    return await new Promise<boolean>((resolve) => {
      const win = new WebviewWindow(label, {
        ...documentFrame,
        url: "index.html",
        title: "创意阅读 · Loop",
        visible: false,
        focus: false,
        width: area.width,
        height: area.height,
        minWidth: Math.min(450, area.width),
        minHeight: Math.min(260, area.height),
        center: true,
      });
      void win.once("tauri://created", () => resolve(true));
      void win.once("tauri://error", () => resolve(false));
    });
  } catch {
    return false;
  }
}

export async function cite(open: Ctx["openChat"], evidence: string, images: string[]) {
  const key = "creative." + crypto.randomUUID();
  if (images.length) {
    const files = await invoke<string[]>("creative_stage", { images });
    changeDraft("context." + key, files);
  }
  open({ key, title: "创意橱窗 · 引用", evidence, prompt: "" });
}

// Same-origin webviews only. The main window owns draft paths and never
// accepts file names from a reader. Acknowledge only after staging succeeds.
export const channelName = "loop-creative-reader";
export function useCreativeReader(open: Ctx["openChat"], refresh: Ctx["refresh"]) {
  const host = useRef({ open, refresh });
  host.current = { open, refresh };
  useEffect(() => {
    if (!window.BroadcastChannel) return;
    const channel = new BroadcastChannel(channelName);
    channel.onmessage = async ({ data }) => {
      if (data.type === "changed") host.current.refresh();
      if (data.type !== "cite") return;
      try {
        await cite(host.current.open, data.evidence, data.images);
        if (isTauri()) {
          const main = getCurrentWindow();
          await main.show();
          await main.unminimize();
          await main.setFocus();
        }
        channel.postMessage({ ack: data.id });
      } catch (error) {
        channel.postMessage({ ack: data.id, error: String(error) });
      }
    };
    return () => channel.close();
  }, []);
}
