import { useEffect, useRef, useState } from "react";
import type { CanvasRequest } from "../sdk";
import { file, generate, types, type Bridge, type Card } from "./board";
import { Media, Tool } from "./Media";

type Close = () => void;
type Make = (blob: Blob, name: string, kind?: "image" | "video" | "audio") => Promise<string>;

async function imageBitmap(card: Card) { return createImageBitmap(await file(card.id)); }
async function cropBlob(card: Card, ratio: number) {
  const source = await imageBitmap(card);
  try {
    const sourceRatio = source.width / source.height;
    const w = sourceRatio > ratio ? Math.round(source.height * ratio) : source.width;
    const h = sourceRatio > ratio ? source.height : Math.round(source.width / ratio);
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    canvas.getContext("2d")!.drawImage(source, (source.width - w) / 2, (source.height - h) / 2, w, h, 0, 0, w, h);
    return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(Error("裁切失败")), "image/png"));
  } finally { source.close(); }
}

async function videoFrame(card: Card, at: number) {
  const url = URL.createObjectURL(await file(card.id));
  const video = document.createElement("video");
  video.src = url; video.muted = true; video.preload = "auto";
  await new Promise<void>((resolve, reject) => {
    video.onloadedmetadata = () => { video.currentTime = Math.min(Math.max(0, at), video.duration || at); };
    video.onseeked = () => resolve(); video.onerror = () => reject(Error("无法读取视频"));
  });
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth; canvas.height = video.videoHeight;
  canvas.getContext("2d")!.drawImage(video, 0, 0);
  URL.revokeObjectURL(url);
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(Error("取帧失败")), "image/png"));
}

async function trimVideo(card: Card, start: number, end: number) {
  const url = URL.createObjectURL(await file(card.id));
  const video = document.createElement("video");
  video.src = url; video.muted = false; video.volume = 0; video.preload = "auto";
  await new Promise<void>((resolve, reject) => { video.onloadedmetadata = () => resolve(); video.onerror = () => reject(Error("无法读取视频")); });
  const finish = Math.min(video.duration, Math.max(start + .1, end));
  if (!("captureStream" in video) || !window.MediaRecorder) throw Error("当前环境不支持本地视频裁剪");
  const stream = (video as HTMLVideoElement & { captureStream(): MediaStream }).captureStream();
  const formats = [
    ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "mp4"],
    ["video/webm;codecs=vp9,opus", "webm"],
    ["video/webm;codecs=vp8,opus", "webm"],
    ["video/webm", "webm"],
  ] as const;
  const format = formats.find(([mime]) => MediaRecorder.isTypeSupported(mime));
  const recorder = new MediaRecorder(stream, format ? { mimeType: format[0] } : undefined);
  const chunks: Blob[] = [];
  recorder.ondataavailable = e => e.data.size && chunks.push(e.data);
  const done = new Promise<Blob>((resolve) => { recorder.onstop = () => resolve(new Blob(chunks, { type: "video/webm" })); });
  video.currentTime = Math.min(start, video.duration);
  await new Promise<void>(resolve => { video.onseeked = () => resolve(); });
  recorder.start(); await video.play();
  await new Promise(resolve => setTimeout(resolve, Math.max(100, (finish - start) * 1000)));
  video.pause(); recorder.stop(); stream.getTracks().forEach(t => t.stop()); URL.revokeObjectURL(url);
  return { blob: await done, extension: format?.[1] || "webm" };
}

export function VideoTool({ card, close, make }: { card: Card; close: Close; make: Make }) {
  const [duration, setDuration] = useState(0);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const url = useRef("");
  const [mediaUrl, setMediaUrl] = useState("");
  useEffect(() => {
    file(card.id).then(blob => {
      url.current = URL.createObjectURL(blob);
      setMediaUrl(url.current);
      const video = document.createElement("video"); video.src = url.current;
      video.onloadedmetadata = () => { setDuration(video.duration || 0); setEnd(video.duration || 0); };
    }).catch(() => setError("无法读取本机视频"));
    return () => { if (url.current) URL.revokeObjectURL(url.current); };
  }, [card.id]);
  async function frame() {
    setBusy("取帧"); setError("");
    try { await make(await videoFrame(card, (start + end) / 2), card.name.replace(/.[^.]+$/, "") + "-取帧.png", "image"); close(); }
    catch (e) { setError(String(e)); } finally { setBusy(""); }
  }
  async function trim() {
    setBusy("裁剪"); setError("");
    try { const result = await trimVideo(card, start, end); await make(result.blob, card.name.replace(/\.[^.]+$/, "") + "-裁剪." + result.extension, "video"); close(); }
    catch (e) { setError(String(e)); } finally { setBusy(""); }
  }
  return <ToolDialog title="视频工具" close={close}>
    <video className="ag-video-tool-preview" src={mediaUrl || undefined} controls />
    <div className="ag-time-fields"><label>入点 <input type="number" min="0" max={duration} step=".1" value={start} onChange={e => setStart(Number(e.target.value))}/></label><label>出点 <input type="number" min={start} max={duration} step=".1" value={end} onChange={e => setEnd(Number(e.target.value))}/></label><span>总时长 {duration.toFixed(1)} 秒</span></div>
    {error && <p className="ag-error">{error}</p>}
    <footer><button disabled={!!busy} onClick={() => void frame()}>保存当前帧</button><button className="ag-primary" disabled={!!busy || end <= start} onClick={() => void trim()}>{busy || "裁出新视频"}</button></footer>
  </ToolDialog>;
}

function encodeWav(buffer: AudioBuffer) {
  const channels = buffer.numberOfChannels;
  const length = buffer.length;
  const output = new ArrayBuffer(44 + length * channels * 2);
  const view = new DataView(output);
  const write = (offset: number, value: string) => [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  write(0, "RIFF"); view.setUint32(4, 36 + length * channels * 2, true); write(8, "WAVE");
  write(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, channels, true);
  view.setUint32(24, buffer.sampleRate, true); view.setUint32(28, buffer.sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true); view.setUint16(34, 16, true); write(36, "data"); view.setUint32(40, length * channels * 2, true);
  const data = Array.from({ length: channels }, (_, channel) => buffer.getChannelData(channel));
  let offset = 44;
  for (let index = 0; index < length; index++) for (let channel = 0; channel < channels; channel++) {
    const sample = Math.max(-1, Math.min(1, data[channel][index]));
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true); offset += 2;
  }
  return new Blob([output], { type: "audio/wav" });
}

async function renderAudio(card: Card, start: number, end: number, volume: number, fadeIn: number, fadeOut: number) {
  const sourceContext = new AudioContext();
  try {
    const decoded = await sourceContext.decodeAudioData(await (await file(card.id)).arrayBuffer());
    const from = Math.max(0, Math.min(start, decoded.duration));
    const to = Math.max(from + 0.02, Math.min(end, decoded.duration));
    const length = Math.ceil((to - from) * decoded.sampleRate);
    const offline = new OfflineAudioContext(decoded.numberOfChannels, length, decoded.sampleRate);
    const source = offline.createBufferSource(); source.buffer = decoded;
    const gain = offline.createGain(); gain.gain.setValueAtTime(Math.max(0, volume), 0);
    const inTime = Math.min(fadeIn, to - from);
    const outTime = Math.min(fadeOut, to - from);
    if (inTime > 0) { gain.gain.setValueAtTime(0, 0); gain.gain.linearRampToValueAtTime(Math.max(0, volume), inTime); }
    if (outTime > 0) { gain.gain.setValueAtTime(Math.max(0, volume), Math.max(0, to - from - outTime)); gain.gain.linearRampToValueAtTime(0, to - from); }
    source.connect(gain); gain.connect(offline.destination); source.start(0, from, to - from);
    return await offline.startRendering();
  } finally { await sourceContext.close(); }
}

async function encodeAudio(buffer: AudioBuffer) {
  const formats = [
    ["audio/mp4", "m4a"],
    ["audio/webm;codecs=opus", "webm"],
    ["audio/webm", "webm"],
  ] as const;
  const format = formats.find(([mime]) => MediaRecorder.isTypeSupported(mime));
  if (!format) return { blob: encodeWav(buffer), extension: "wav" };
  const context = new AudioContext();
  try {
    const destination = context.createMediaStreamDestination();
    const source = context.createBufferSource(); source.buffer = buffer; source.connect(destination);
    const recorder = new MediaRecorder(destination.stream, { mimeType: format[0] });
    const chunks: Blob[] = [];
    const done = new Promise<Blob>((resolve, reject) => {
      recorder.ondataavailable = event => event.data.size && chunks.push(event.data);
      recorder.onerror = () => reject(Error("音频编码失败"));
      recorder.onstop = () => resolve(new Blob(chunks, { type: format[0] }));
    });
    recorder.start(); await context.resume(); source.start();
    await new Promise<void>(resolve => { source.onended = () => resolve(); });
    recorder.stop();
    return { blob: await done, extension: format[1] };
  } catch {
    return { blob: encodeWav(buffer), extension: "wav" };
  } finally { await context.close(); }
}

export function AudioTool({ card, close, make }: { card: Card; close: Close; make: Make }) {
  const [duration, setDuration] = useState(0);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [volume, setVolume] = useState(1);
  const [fadeIn, setFadeIn] = useState(0);
  const [fadeOut, setFadeOut] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let dead = false;
    file(card.id).then(blob => { const audio = new Audio(URL.createObjectURL(blob)); audio.onloadedmetadata = () => { if (!dead) { setDuration(audio.duration || 0); setEnd(audio.duration || 0); } URL.revokeObjectURL(audio.src); }; }).catch(() => { if (!dead) setError("无法读取本机音频"); });
    return () => { dead = true; };
  }, [card.id]);
  async function submit() {
    setBusy(true); setError("");
    try { const result = await encodeAudio(await renderAudio(card, start, end, volume, fadeIn, fadeOut)); await make(result.blob, card.name.replace(/\.[^.]+$/, "") + "-剪辑." + result.extension, "audio"); close(); }
    catch (e) { setError(String(e)); } finally { setBusy(false); }
  }
  return <ToolDialog title="音频工具" close={close}>
    <div className="ag-time-fields"><label>入点 <input type="number" min="0" max={duration} step=".1" value={start} onChange={e => setStart(Number(e.target.value))}/></label><label>出点 <input type="number" min={start} max={duration} step=".1" value={end} onChange={e => setEnd(Number(e.target.value))}/></label><span>总时长 {duration.toFixed(1)} 秒</span></div>
    <div className="ag-audio-fields"><label>音量 <input type="range" min="0" max="2" step=".05" value={volume} onChange={e => setVolume(Number(e.target.value))}/>{volume.toFixed(2)}×</label><label>淡入 <input type="number" min="0" max={end - start} step=".1" value={fadeIn} onChange={e => setFadeIn(Number(e.target.value))}/> 秒</label><label>淡出 <input type="number" min="0" max={end - start} step=".1" value={fadeOut} onChange={e => setFadeOut(Number(e.target.value))}/> 秒</label></div>
    <p className="ag-muted">输出 WAV，原音频保留在画布上。适合先截取片段，再接入后续创作。</p>
    {error && <p className="ag-error">{error}</p>}
    <footer><button onClick={close}>取消</button><button className="ag-primary" disabled={busy || end <= start} onClick={() => void submit()}>{busy ? "处理中…" : "保存新音频"}</button></footer>
  </ToolDialog>;
}

export function CropTool({ card, close, make }: { card: Card; close: Close; make: Make }) {
  const presets = ["1:1", "4:5", "3:4", "2:3", "9:16", "16:9", "4:3", "3:2", "21:9"];
  const [ratio, setRatio] = useState("1:1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ratioNumber = ratio.split(":").map(Number).reduce((a, b) => a / b);
  async function submit() {
    setBusy(true); setError("");
    try { await make(await cropBlob(card, ratioNumber), card.name.replace(/\.[^.]+$/, "") + "-" + ratio.replace(":", "x") + ".png"); close(); }
    catch (e) { setError(String(e)); } finally { setBusy(false); }
  }
  return <ToolDialog title="裁切 / 平台尺寸" close={close}>
    <div className="ag-crop-preview" style={{ aspectRatio: String(ratioNumber) }}><Media card={card} small /></div>
    <div className="ag-preset-grid">{presets.map(p => <button key={p} aria-pressed={p === ratio} onClick={() => setRatio(p)}>{p}</button>)}</div>
    <p className="ag-muted">裁切框保持比例，原图保留在画布上。</p>
    {error && <p className="ag-error">{error}</p>}
    <footer><button onClick={close}>取消</button><button className="ag-primary" disabled={busy} onClick={() => void submit()}>{busy ? "处理中…" : "裁出新素材"}</button></footer>
  </ToolDialog>;
}

export function AnnotateTool({ card, close, make, after }: { card: Card; close: Close; make: Make; after(id: string): void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [prompt, setPrompt] = useState("");
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const drawing = useRef(false);
  useEffect(() => {
    let dead = false;
    imageBitmap(card).then(source => {
      if (dead) return;
      const el = canvas.current!;
      const scale = Math.min(1, 760 / source.width, 520 / source.height);
      el.width = Math.round(source.width * scale); el.height = Math.round(source.height * scale);
      el.getContext("2d")!.drawImage(source, 0, 0, el.width, el.height);
      source.close(); setReady(true);
    }).catch(e => setError(String(e)));
    return () => { dead = true; };
  }, [card]);
  function point(e: React.PointerEvent<HTMLCanvasElement>) {
    const r = canvas.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (canvas.current!.width / r.width), y: (e.clientY - r.top) * (canvas.current!.height / r.height) };
  }
  function down(e: React.PointerEvent<HTMLCanvasElement>) {
    drawing.current = true; canvas.current!.setPointerCapture(e.pointerId);
    const p = point(e); const ctx = canvas.current!.getContext("2d")!;
    ctx.strokeStyle = "#ff5c39"; ctx.lineWidth = Math.max(4, canvas.current!.width / 110); ctx.lineCap = "round";
    ctx.beginPath(); ctx.moveTo(p.x, p.y);
  }
  function move(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!drawing.current) return;
    const p = point(e); const ctx = canvas.current!.getContext("2d")!;
    ctx.lineTo(p.x, p.y); ctx.stroke();
  }
  async function submit() {
    if (!ready || !prompt.trim()) return;
    setBusy(true);
    try {
      const blob = await new Promise<Blob>((resolve, reject) => canvas.current!.toBlob(b => b ? resolve(b) : reject(Error("批注失败")), "image/png"));
      const id = await make(blob, card.name.replace(/\.[^.]+$/, "") + "-批注.png");
      after(id); close();
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  }
  return <ToolDialog title="批注改图" close={close}>
    <p className="ag-muted">在图上涂出要修改的区域，再写一句修改要求。原图和批注图会一起作为参考。</p>
    <div className="ag-annotate"><canvas ref={canvas} onPointerDown={down} onPointerMove={move} onPointerUp={() => { drawing.current = false; }} /></div>
    <textarea value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="例如：把标记区域改成深绿色，保留主体和光线" rows={2}/>
    {error && <p className="ag-error">{error}</p>}
    <footer><button onClick={close}>取消</button><button className="ag-primary" disabled={busy || !ready || !prompt.trim()} onClick={() => void submit()}>{busy ? "处理中…" : "保存批注素材"}</button></footer>
  </ToolDialog>;
}

export function CompareTool({ cards, close }: { cards: Card[]; close: Close }) {
  const [scale, setScale] = useState(1);
  return <ToolDialog title={"并排对比 · " + cards.length + " 项"} close={close} wide>
    <div className="ag-compare" style={{ transform: "scale(" + scale + ")" }}>{cards.map(card => <figure key={card.id}><Media card={card}/><figcaption>{card.name}</figcaption></figure>)}</div>
    <label className="ag-range">共同缩放 <input type="range" min=".5" max="2" step=".05" value={scale} onChange={e => setScale(Number(e.target.value))}/>{Math.round(scale * 100)}%</label>
    <footer><button className="ag-primary" onClick={close}>完成对比</button></footer>
  </ToolDialog>;
}

export function ConsistencyTool({ cards, close }: { cards: Card[]; close: Close }) {
  const rows = [
    ["类型", cards.map(c => types[c.kind]).join(" / ")],
    ["模型", cards.map(c => c.request?.model || "本地素材").join(" / ")],
    ["画幅", cards.map(c => c.request?.ratio || "—").join(" / ")],
    ["清晰度", cards.map(c => c.request?.resolution || "—").join(" / ")],
    ["参考图", cards.map(c => c.refs.length ? c.refs.length + " 张" : "无").join(" / ")],
    ["提示词主干", cards.map(c => c.request?.prompt?.slice(0, 32) || "—").join(" / ")],
  ];
  const unequal = rows.filter(([, value]) => new Set(value.split(" / ")).size > 1).length;
  return <ToolDialog title="一致性检查" close={close}>
    <p className="ag-muted">{unequal ? "发现 " + unequal + " 项声明信息不一致。这里只比较任务参数，不判断画面像不像。" : "选中素材的声明信息一致。画面是否相似仍需要并排查看。"}</p>
    <div className="ag-check-table">{rows.map(([label, value]) => <div key={label}><b>{label}</b><span className={new Set(value.split(" / ")).size > 1 ? "ag-warning" : ""}>{value}</span></div>)}</div>
    <footer><button className="ag-primary" onClick={close}>知道了</button></footer>
  </ToolDialog>;
}

const axes = ["风格", "光线", "视角", "场景", "主体", "画幅", "配色", "时间", "姿态", "景别"];
export function VariationsTool({ bridge, card, close, viewport, created }: { bridge: Bridge; card: Card; close: Close; viewport: { x: number; y: number }; created(id: string): void }) {
  const [selected, setSelected] = useState<string[]>(["风格", "视角", "配色"]);
  const request = card.request;
  if (!request) return <ToolDialog title="组图" close={close}><p className="ag-error">这份素材没有生成参数，无法自动组图。</p></ToolDialog>;
  const base = request;
  function toggle(axis: string) { setSelected(s => s.includes(axis) ? s.filter(x => x !== axis) : [...s, axis]); }
  function submit() {
    selected.slice(0, 6).forEach((axis, index) => {
      const next: CanvasRequest = { ...base, prompt: base.prompt + "。保持主体和整体风格，改变" + axis + "方向，生成第" + (index + 1) + "个方案。" };
      created(generate(bridge, next, [card], viewport));
    });
    close();
  }
  return <ToolDialog title="组图 / 批量发散" close={close}>
    <p className="ag-muted">以当前素材为锚点，选择变化方向。每个方向生成一张新素材并连回锚点。</p>
    <div className="ag-axis-grid">{axes.map(axis => <button key={axis} aria-pressed={selected.includes(axis)} onClick={() => toggle(axis)}>{axis}</button>)}</div>
    <footer><button onClick={close}>取消</button><button className="ag-primary" disabled={!selected.length} onClick={submit}>生成 {selected.length} 个方案</button></footer>
  </ToolDialog>;
}

export function ToolDialog({ title, close, children, wide = false }: { title: string; close: Close; children: React.ReactNode; wide?: boolean }) {
  return <div className="ag-shade" onClick={close}><section className={"ag-tool-dialog ag-panel" + (wide ? " ag-wide-dialog" : "")} role="dialog" aria-label={title} onClick={e => e.stopPropagation()}>
    <header><strong>{title}</strong><Tool name="close" label="关闭" click={close}/></header>{children}
  </section></div>;
}
