/**
 * How the phone UI reaches the computer. The pages call the same `loop.*` functions as the desktop;
 * only the transport differs: commands go to the app's Rust part (`remote_call`), which seals them
 * for the computer, and the computer's events come back under the same `loop://…` names.
 */
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import type { Transport } from "../loop/transport";

export const remoteTransport: Transport = {
  call: (cmd, args) => tauriInvoke("remote_call", { cmd, args }),
  listen: tauriListen,
};

export type LinkStatus =
  | { state: "connecting" }
  | { state: "online" }
  | { state: "host-offline" }
  | { state: "reconnecting"; reason: string }
  | { state: "unpaired" };

export interface RemoteStatus { paired: boolean; hostName: string | null; name: string | null; selfId: string | null; status: LinkStatus | null }

export const remote = {
  status: () => tauriInvoke<RemoteStatus>("remote_status"),
  /** Pair with the computer whose QR code text is `link`; waits for the yes on the computer. */
  pair: (link: string, token: string, name: string) => tauriInvoke<string>("remote_pair", { link, token, name }),
  forget: () => tauriInvoke("remote_forget"),
};

export function onStatus(fn: (s: LinkStatus) => void): () => void {
  const un = tauriListen<LinkStatus>("remote://status", (e) => fn(e.payload));
  un.catch(() => {});
  return () => { un.then((u) => u()).catch(() => {}); };
}

/** What the screen says about the link. */
export function statusText(s: LinkStatus | null, hostName: string | null): { text: string; tone: "ok" | "warn" | "bad" } {
  const h = hostName ?? "电脑";
  switch (s?.state) {
    case "online": return { text: `已连上「${h}」`, tone: "ok" };
    case "host-offline": return { text: `「${h}」不在线：它睡着了或没开 Loop。显示的是最后看到的内容`, tone: "warn" };
    case "reconnecting": return { text: "连不上，正在重试…", tone: "warn" };
    case "unpaired": return { text: `「${h}」已把这部手机移除。请重新配对`, tone: "bad" };
    default: return { text: "连接中…", tone: "warn" };
  }
}
