import { expect, test } from "bun:test";
import { api } from "../src/lib/api";
import { reconnect, watch } from "../src/lib/hub";

test("dock and live screens share native frames and release the decoder when hidden", async () => {
  const sockets: Socket[] = [];
  const frames: Frame[] = [];
  const configs: string[] = [];
  const renders: Frame[] = [];
  const document = Object.assign(new EventTarget(), { hidden: false });
  let paint: FrameRequestCallback | undefined;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    messages: string[] = [];
    onmessage?: (event: {data: ArrayBuffer}) => void;
    constructor(public url: string) { sockets.push(this); }
    send(message: string) { this.messages.push(message); }
    packet(flags: number, ...bytes: number[]) {
      this.onmessage?.({data: new Uint8Array([flags,0,0,0,0,0,0,0,0,...bytes]).buffer});
    }
    close() { this.readyState = 3; }
  }
  class Frame {
    displayWidth = 720;
    displayHeight = 1280;
    closed = false;
    close() { this.closed = true; }
  }
  class Decoder {
    state = "unconfigured";
    decodeQueueSize = 0;
    constructor(private callbacks: {output(frame: Frame): void}) {}
    configure(options: VideoDecoderConfig) {
      configs.push(options.hardwareAcceleration!);
      if (options.hardwareAcceleration === "prefer-hardware") throw Error("unavailable");
      this.state = "configured";
    }
    decode() {
      const frame = new Frame();
      frames.push(frame);
      this.callbacks.output(frame);
    }
    close() { this.state = "closed"; }
  }
  const canvas = () => ({width: 0, height: 0, getContext: () => ({drawImage: (frame: Frame) => renders.push(frame)})}) as unknown as HTMLCanvasElement;
  const globals = { document, WebSocket: Socket, VideoDecoder: Decoder, EncodedVideoChunk: class {},
    requestAnimationFrame: (cb: FrameRequestCallback) => { paint = cb; return 1; },
    cancelAnimationFrame: () => { paint = undefined; },
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const server = api.serverConfig;
  const stop: (() => void)[] = [];
  try {
    for (const [key,value] of Object.entries(globals)) Object.defineProperty(globalThis,key,{configurable:true,value});
    api.serverConfig = async () => ({port: 12345, token: "mock"});
    const dock = canvas();
    stop.push(watch("fixture", dock, () => {}, 3000));
    await Bun.sleep(0);
    const ws = sockets[0];
    expect(ws.url).toContain("preview=1");
    ws.packet(1,0,0,1,0x67,0x42,0xe0,0x1f,0,0,1,0x68,1);
    ws.packet(2,0,0,1,0x65);
    ws.packet(0,0,0,1,0x41);
    expect(configs).toEqual(["prefer-hardware","no-preference"]);
    expect(frames).toHaveLength(1);
    paint!(1);
    expect(dock.height).toBe(240);
    const full = canvas();
    const detach = watch("fixture",full,()=>{});
    stop.push(detach);
    expect(sockets).toHaveLength(1);
    expect(ws.messages).toEqual(["live"]);
    paint!(2);
    expect(full.height).toBe(1280);
    expect(renders[0]).toBe(renders[1]);
    ws.packet(2,0,0,1,0x65);
    ws.packet(0,0,0,1,0x41);
    expect(frames[1].closed).toBe(true);
    paint!(3);
    expect(renders[2]).toBe(frames[2]);
    stop.pop()!();
    expect(ws.messages).toEqual(["live","preview"]);
    document.hidden=true;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(frames.every(frame=>frame.closed)).toBe(true);
    expect(ws.readyState).toBe(3);
    document.hidden=false;
    document.dispatchEvent(new Event("visibilitychange"));
    reconnect("fixture");
    await Bun.sleep(0);
    expect(sockets).toHaveLength(2);
    ws.packet(2,0,0,1,0x65);
    expect(frames).toHaveLength(3);
  } finally {
    stop.reverse().forEach(detach=>detach());
    api.serverConfig = server;
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis,key,previous[key]);
      else Reflect.deleteProperty(globalThis,key);
    }
  }
});
