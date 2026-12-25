import { useEffect, useRef } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { SpaceProps } from "../../spaces/sdk";
import type { Ctx } from "./LoopApp";
import { invoke } from "./transport";
import { changeDraft } from "./ui/fileDraft";

type Api = NonNullable<SpaceProps["creative"]>;
export function readerApi(toast: SpaceProps["toast"]): Pick<Api, "read" | "photo" | "translate" | "items" | "open"> {
  return {
    read: (id, index, refresh) => invoke("creative_read", { id, index, refresh }),
    photo: (id, index, slot) => invoke("creative_photo", { id, index, slot }),
    translate: (id, parts) => invoke("creative_translate", { id, parts }),
    items: (action, id, value) => invoke("creative_items", { action, id, value }),
    open(url) {
      if (/^https?:\/\//i.test(url)) openUrl(url).catch(() => toast("无法打开链接", true));
    },
  };
}

export async function openReader(id: number) {
  if (!isTauri() || !window.BroadcastChannel) return false;
  try {
    const label = "reader-" + id;
    const active = await WebviewWindow.getByLabel(label);
    if (active) {
      await active.unminimize();
      await active.setFocus();
      return true;
    }
    return await new Promise<boolean>((resolve) => {
      const win = new WebviewWindow(label, {
        url: "index.html",
        title: "创意阅读 · Loop",
        maximized: true,
        focus: true,
        width: 1060,
        height: 800,
        minWidth: 480,
        minHeight: 420,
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
