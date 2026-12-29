import { useEffect, useRef } from "react";
import { loop, onApproval, onComputerTask, onErrand, type PhoneView, type Transfer } from "../api";
import { listen } from "../transport";
import { isViewingThread, onChatNotice } from "../pages/chatStore";
import { createAlerts } from "./events";
import { readingVolume } from "./catalog";
import { current, play, stopAudio, unlock } from "./player";

type Change = {kind:string; runId?:string; detail?:string};
let desktop: ReturnType<typeof createAlerts> | undefined;
export function exchangeComplete(job: {id:string; outgoing:boolean}) {
  desktop?.accept({scene:job.outgoing ? "transfer" : "material", id:"exchange:" + job.id});
}
export function trackBatch(taskIds: string[]) {
  desktop?.trackBatch(taskIds);
}

// Subscribe in the main desktop window only, independent of route, drawer or tray visibility.
export function useSounds(phones: PhoneView[]) {
  const seeded = useRef(false);
  useEffect(() => {
    let disposed = false;
    const service = createAlerts(current, signal => {
      const quiet = signal.scene === "reply" && isViewingThread(signal.thread) && !document.hidden && document.hasFocus();
      void play(current().sounds[signal.scene].cue, quiet ? readingVolume : 1);
    });
    desktop = service;
    seeded.current = false;
    const { accept } = service;
    const unsubs = [
      onChatNotice(accept),
      onApproval(a => {
        if (!a.closed) accept({scene:a.kind === "computer-question" ? "question" : "approval", id:a.id, thread:a.threadId});
      }),
      onErrand(service.task), onComputerTask(service.task),
    ];

    // Only events after startup. Serial pagination prevents overlaps, and the cursor
    // advances even when muted. Some cloud and exchange updates have no bus message.
    let cursor: number | undefined;
    const started = Date.now();
    let busy = false, pending = false;
    const sync = async () => {
      if (busy) { pending = true; return; }
      busy = true;
      try {
        do {
          pending = false;
          const page = await loop.deviceEvents({since:cursor});
          if (disposed) return;
          const first = cursor === undefined;
          for (const event of first ? page.items.slice().reverse() : page.items) {
            if (event.at >= started && Date.now() - event.at < 30000) service.device(event);
          }
          if (!first && page.more && page.next !== cursor) pending = true;
          cursor = page.next;
        } while (pending);
      } catch { /* Retry from the same cursor on the next host update. */ }
      finally { busy = false; }
    };
    void sync();
    const poll = setInterval(sync, 5000);
    const changed = listen<Change[]>("loop://changed", ({payload}) => {
      if (!Array.isArray(payload)) return;
      for (const ev of payload) {
        if (!ev.runId) continue;
        if (ev.kind === "start") accept({scene:"start",id:ev.runId});
        if (ev.kind === "done" || ev.kind === "failed") {
          const thread = payload.find(x=>x.kind==="told" && x.runId===ev.runId)?.detail;
          accept({scene:ev.kind==="done"?"done":"failure",id:ev.runId,thread});
        }
        if (ev.kind === "waiting") {
          // Human-only asks are also in device_event, keyed by ask id.
          const kind = ev.detail?.split(":",1)[0];
          if (kind === "Decide" || kind === "Confirm") {
            accept({scene:kind==="Decide"?"question":"approval",id:ev.detail?.match(/\(([^()]+)\)$/)?.[1] || ev.runId});
          }
        }
      }
      void sync();
    });
    const web = listen<{id:string;threadId?:string;status:"running"|"waiting"|"done"|"failed";revision:number}>("loop://web-task", ({payload:t}) => {
      const scene = {running:"start",waiting:"takeover",done:"done",failed:"failure"} as const;
      accept({scene:scene[t.status], id:t.id+":"+t.revision, thread:t.threadId});
    });
    const transfer = listen<Transfer>("loop://transfer", ({payload:t}) => {
      if (t.status === "done" && (!t.endedAt || t.endedAt >= started)) {
        accept({scene:t.direction==="down"?"material":"transfer", id:"adb:"+t.id});
      }
    });
    document.addEventListener("pointerdown", unlock, true);
    document.addEventListener("keydown", unlock, true);
    return () => {
      disposed = true;
      clearInterval(poll);
      unsubs.forEach(off => off());
      for (const off of [changed, web, transfer]) void off.then(fn=>fn()).catch(()=>{});
      document.removeEventListener("pointerdown", unlock, true);
      document.removeEventListener("keydown", unlock, true);
      service.dispose();
      desktop = undefined;
      stopAudio();
    };
  }, []);
  useEffect(() => {
    if (seeded.current || !phones.length) return;
    seeded.current = true;
    for (const p of phones) {
      if (p.linkState === "offline" || p.linkState === "mismatch") desktop?.disconnected.add(p.id);
    }
  }, [phones]);
}
