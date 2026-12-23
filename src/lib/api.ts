import { invoke } from "@tauri-apps/api/core";

export interface Device {
  serial: string;
  alias: string;
  groupName: string;
  tags: string[];
  note: string;
  remoteAddr: string | null;
  state: string;
  model: string | null;
  transport: "usb" | "tcp";
  online: boolean;
  mirroring: boolean;
}

export type DeviceMeta = Pick<Device, "serial" | "alias" | "groupName" | "tags" | "note" | "remoteAddr">;

export interface BatchResult {
  serial: string;
  ok: boolean;
  output: string;
}

export type ObserveMode = "tree" | "screen" | "both";

export interface UiNode {
  idx: number;
  parent: number | null;
  id: string;
  text: string;
  desc: string;
  class: string;
  bounds: { left: number; top: number; right: number; bottom: number };
  clickable: boolean;
  scrollable: boolean;
}

export interface Observation {
  serial: string;
  at: number;
  screenshotError: string | null;
  tree: { rotation: number; nodes: UiNode[] } | null;
  treeError: string | null;
  foreground: string | null;
  timings: { screencapMs: number | null; dumpMs: number | null; foregroundMs: number | null; totalMs: number };
  screenshotB64: string | null;
  treeLines: string | null;
}

export type Action =
  | { type: "tap"; x: number; y: number }
  | { type: "longPress"; x: number; y: number; ms?: number }
  | { type: "swipe"; x1: number; y1: number; x2: number; y2: number; ms?: number }
  | { type: "text"; text: string }
  | { type: "key"; code: number }
  | { type: "back" }
  | { type: "home" }
  | { type: "launch"; package: string }
  | { type: "stop"; package: string };

export const api = {
  serverConfig: () => invoke<{ port: number; token: string }>("server_config"),
  listDevices: () => invoke<Device[]>("list_devices"),
  saveDeviceMeta: (meta: DeviceMeta) => invoke<void>("save_device_meta", { meta }),
  forgetDevice: (serial: string) => invoke<void>("forget_device", { serial }),
  connectRemote: (addr: string) => invoke<string>("connect_remote", { addr }),
  disconnectRemote: (addr: string) => invoke<string>("disconnect_remote", { addr }),
  enableWifi: (serial: string) => invoke<string>("enable_wifi", { serial }),
  stopMirror: (serial: string) => invoke<void>("stop_mirror", { serial }),
  setMirrorOptions: (maxSize: number, bitRate: number, maxFps: number) =>
    invoke<void>("set_mirror_options", { maxSize, bitRate, maxFps }),
  batchShell: (serials: string[], command: string) => invoke<BatchResult[]>("batch_shell", { serials, command }),
  batchInstall: (serials: string[], apk: string) => invoke<BatchResult[]>("batch_install", { serials, apk }),
  batchPush: (serials: string[], local: string, remoteDir: string) =>
    invoke<BatchResult[]>("batch_push", { serials, local, remoteDir }),
  batchReboot: (serials: string[]) => invoke<BatchResult[]>("batch_reboot", { serials }),
  batchLaunch: (serials: string[], pkg: string) => invoke<BatchResult[]>("batch_launch", { serials, package: pkg }),
  adbLocation: () => invoke<string>("adb_location"),
  observe: (serial: string, mode: ObserveMode = "both") => invoke<Observation>("observe", { serial, mode }),
  act: (serial: string, action: Action) => invoke<{ ms: number; via: string | null }>("act", { serial, action }),
};

let cfg: Promise<{ port: number; token: string }> | null = null;
export function wsUrl(path: string): Promise<string> {
  cfg ??= api.serverConfig().catch(error => { cfg = null; throw error; });
  return cfg.then(({ port, token }) => `ws://127.0.0.1:${port}${path}?token=${token}`);
}

export const KEY = { HOME: 3, BACK: 4, VOLUME_UP: 24, VOLUME_DOWN: 25, POWER: 26, ENTER: 66, DEL: 67, APP_SWITCH: 187 };

export type ControlMsg =
  | { t: "touch"; a: 0 | 1 | 2; x: number; y: number }
  | { t: "scroll"; x: number; y: number; dx: number; dy: number }
  | { t: "key"; code: number; a?: 0 | 1 }
  | { t: "back" }
  | { t: "text"; text: string };

/** One shared control socket. Every message names its targets, which is how sync control fans out. */
class ControlChannel {
  private ws: WebSocket | null = null;
  private queue: string[] = [];
  private connecting = false;
  /** Listeners that see every message the user sends (示范 records them). */
  readonly taps = new Set<(targets: string[], msg: ControlMsg) => void>();

  send(targets: string[], msg: ControlMsg) {
    if (targets.length === 0) return;
    this.taps.forEach((f) => f(targets, msg));
    const data = JSON.stringify({ ...msg, targets });
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
    else {
      this.queue.push(data);
      this.connect();
    }
  }

  private async connect() {
    if (this.connecting) return;
    this.connecting = true;
    const ws = new WebSocket(await wsUrl("/control"));
    ws.onopen = () => {
      this.ws = ws;
      this.connecting = false;
      for (const d of this.queue.splice(0)) ws.send(d);
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      this.connecting = false;
    };
  }
}

export const control = new ControlChannel();
