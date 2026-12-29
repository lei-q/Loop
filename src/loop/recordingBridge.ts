import { invoke, isTauri } from "@tauri-apps/api/core";
import { currentMonitor, getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { SpaceProps } from "../../spaces/sdk";
import { wsUrl } from "../lib/api";
import { DeviceStream } from "../lib/stream";
import type { Ctx } from "./LoopApp";

type Bridge = NonNullable<SpaceProps["recording"]>;

// A connection is only ready after decoding its first frame. Never reopen a sensor
// after disconnect. Abort closes even an in-flight connection on page exit.
function phoneStream(serial: string, source: Parameters<Bridge["open"]>[1], signal: AbortSignal, onOrientation?: (degrees: number) => void) {
  return new Promise<MediaStream>((resolve, reject) => {
    let media: MediaStream | undefined;
    let stop = () => {};
    let closed = false;
    const timer = setTimeout(() => fail("手机没有返回数据，请解锁后重试"), 18000);
    function ready(stream: MediaStream) {
      clearTimeout(timer);
      media = stream;
      resolve(stream);
    }
    function fail(message: string) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      stop();
      for (const track of media?.getTracks() ?? []) {
        track.stop();
        if (!signal.aborted) track.dispatchEvent(new Event("ended"));
      }
      reject(new Error(message));
    }
    signal.addEventListener("abort", () => fail("已关闭"), { once: true });
    if (signal.aborted) return fail("已取消");
    if (source !== "mic") {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d", { alpha: false })!;
      const feed = new DeviceStream(
        serial,
        false,
        {
          onOrientation,
          onError: fail,
          onEnded: () => fail("手机画面已断开"),
          onFrame(frame) {
            try {
              if (closed) return;
              if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
                canvas.width = frame.displayWidth;
                canvas.height = frame.displayHeight;
              }
              ctx.drawImage(frame, 0, 0);
              if (!media) ready(canvas.captureStream(60));
            } catch {
              fail("无法读取手机画面");
            } finally {
              frame.close();
            }
          },
        },
        source === "screen" ? undefined : source,
      );
      stop = () => feed.close();
      return;
    }
    const audio = new AudioContext({ sampleRate: 48000 });
    const dest = audio.createMediaStreamDestination();
    let next = 0;
    let socket: WebSocket | undefined;
    stop = () => {
      socket?.close();
      void audio.close();
    };
    void Promise.all([audio.resume(), wsUrl("/record/mic/" + encodeURIComponent(serial))])
      .then(([, url]) => {
        if (closed) return;
        const ws = (socket = new WebSocket(url));
        ws.binaryType = "arraybuffer";
        ws.onclose = () => fail("手机麦克风已断开");
        ws.onmessage = ({ data }) => {
          if (closed) return;
          if (typeof data === "string") return fail(JSON.parse(data).message);
          if (next > audio.currentTime + 0.35) return;
          const pcm = new Int16Array(data);
          const buffer = audio.createBuffer(2, pcm.length / 2, 48000);
          for (let c = 0; c < 2; c++) {
            const channel = buffer.getChannelData(c);
            for (let i = 0; i < channel.length; i++) channel[i] = pcm[i * 2 + c] / 32768;
          }
          const node = audio.createBufferSource();
          node.buffer = buffer;
          node.connect(dest);
          if (next < audio.currentTime) next = audio.currentTime + 0.04;
          node.start(next);
          next += buffer.duration;
          if (!media) ready(dest.stream);
        };
      })
      .catch(() => fail("无法连接手机麦克风"));
  });
}

async function save(file: Blob, name: string) {
  const mp4 = file.type.includes("mp4");
  if (!isTauri()) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download = name + (mp4 ? ".mp4" : ".webm");
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    return "浏览器下载 · " + a.download;
  }
  if (!(await invoke<boolean>("recording_save", { name, size: file.size, mp4 }))) return null;
  try {
    const chunk = 2 * 1024 * 1024;
    for (let i = 0; i < file.size; i += chunk)
      await invoke("recording_chunk", await file.slice(i, i + chunk).arrayBuffer());
    return await invoke<string>("recording_finish", { commit: true });
  } catch (error) {
    await invoke("recording_finish", { commit: false }).catch(() => {});
    throw error;
  }
}

async function float() {
  const win = getCurrentWindow();
  const maximized = await win.isMaximized();
  if (maximized) await win.unmaximize();
  const size = await win.innerSize(),
    pos = await win.outerPosition();
  async function restore() {
    await win.setAlwaysOnTop(false);
    await win.setMinSize(new LogicalSize(1280, 800));
    await win.setSize(size);
    await win.setPosition(pos);
    if (maximized) await win.maximize();
  }
  try {
    await win.setMinSize(new LogicalSize(380, 240));
    await win.setSize(new LogicalSize(510, 420));
    await win.setAlwaysOnTop(true);
    return restore;
  } catch (error) {
    await restore();
    throw error;
  }
}

async function regionOverlay() {
  const monitor = await currentMonitor();
  if (!monitor)
    return {
      async set() {},
      async close() {},
    };
  const win = new WebviewWindow("recording-region-overlay", {
    url: "?recording-overlay",
    x: monitor.position.x,
    y: monitor.position.y,
    width: monitor.size.width,
    height: monitor.size.height,
    transparent: true,
    decorations: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focus: false,
    resizable: false,
  });
  await win.setIgnoreCursorEvents(true);
  await win.setContentProtected(true);
  return {
    async set(rect: { x: number; y: number; w: number; h: number }) {
      await win.emit("recording-overlay-rect", rect);
    },
    async close() {
      await win.close().catch(() => {});
    },
  };
}

export function recordingBridge(ctx: Ctx): Bridge {
  const local = ctx.phones.filter((p) => !p.cloud && p.serial);
  return {
    phones: local.map(({ id, name }) => ({ id, name })),
    addPhone: ctx.addPhone,
    save,
    async open(id, source, signal, onOrientation) {
      const phone = local.find((p) => p.id === id);
      if (!phone) throw Error("请先接入安卓手机");
      if (!isTauri() && !new URLSearchParams(location.search).has("ws")) throw Error("请在 LOOP 桌面端连接真实手机");
      return phoneStream(phone.serial, source, signal, onOrientation);
    },
    ...(isTauri() && {
      float,
      regionOverlay,
      async protect() {
        const win = getCurrentWindow();
        await win.setContentProtected(true);
        return () => win.setContentProtected(false);
      },
    }),
  };
}
