import { useEffect, useRef, useState } from "react";
import type { SpaceProps } from "../sdk";
import { pictures, sounds, labels, titleOf, type Picture, type Titles, type Mix, type Source } from "./model";
import { preview, stop, type Tracks } from "./media";
import type { Frames } from "./drawing";
import { FramePicker } from "./PhoneFrame";
import { setView, view, type Shape } from "./model";

export type Bridge = NonNullable<SpaceProps["recording"]>;
type Key = Exclude<Source, "system">;
type Input = {
  stream: MediaStream;
  title: string;
  front: boolean;
  video?: HTMLVideoElement;
  controller: AbortController;
  restore?: () => Promise<void>;
  overlay?: Awaited<ReturnType<NonNullable<Bridge["regionOverlay"]>>>;
};

export function useInputs(
  bridge: Bridge,
  fps: number,
  fault: (message: string, source?: Source) => void,
  resetCrop: () => void,
) {
  const [phoneId, selectPhone] = useState("");
  const phone = phoneId || bridge.phones[0]?.id || "";
  const [front, setFront] = useState(true);
  const [system, setSystem] = useState(false);
  const [busy, setBusy] = useState<Key>();
  const [angles, setAngles] = useState<Partial<Record<Picture, number>>>({});
  const [inputs, setInputs] = useState<Partial<Record<Key, Input>>>({});
  const current = useRef<typeof inputs>({});
  const pending = useRef<AbortController | null>(null);
  const alive = useRef(true);
  // A source may disconnect long after its record checkbox was changed.
  const faultRef = useRef(fault);
  faultRef.current = fault;

  function remove(key: Key) {
    const entry = current.current[key];
    if (!entry) return;
    delete current.current[key];
    if (alive.current && key.startsWith("camera")) setAngles((a) => ({ ...a, [key]: undefined }));
    entry.controller.abort();
    stop(entry.stream);
    if (entry.video) entry.video.srcObject = null;
    if (entry.restore) void entry.restore().catch(() => fault("未能恢复窗口捕获设置，请重新打开 LOOP"));
    if (entry.overlay) void entry.overlay.close().catch(() => {});
    if (alive.current) setInputs({ ...current.current });
  }
  function release() {
    pending.current?.abort();
    for (const key of Object.keys(current.current) as Key[]) remove(key);
  }
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      release();
    };
  }, []);

  async function toggle(key: Key) {
    if (pending.current) {
      if (busy === key) pending.current.abort();
      return;
    }
    if (current.current[key]) {
      remove(key);
      return;
    }
    const controller = (pending.current = new AbortController());
    const signal = controller.signal;
    let stream: MediaStream | undefined, restore: Input["restore"];
    const device = bridge.phones.find((p) => p.id === phone);
    const name =
      key === "desktop" || key === "mic"
        ? labels[key]
        : (device?.name || "手机") +
          " · " +
          (key === "mobile" ? "麦克风" : key.startsWith("camera") ? (front ? "前摄" : "后摄") : "投屏");
    setBusy(key);
    try {
      if (key === "desktop") {
        if (!navigator.mediaDevices?.getDisplayMedia)
          throw Error("当前系统不支持窗口共享，请升级 WebView 或选择手机画面");
        // The system picker requires the original click's user activation.
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: fps } },
          audio: system,
        });
        signal.throwIfAborted();
        if (bridge.protect) {
          try {
            restore = await bridge.protect();
          } catch {
            fault("无法排除 LOOP 窗口，请仅共享目标窗口，避免录入提词器");
          }
        } else if (stream.getVideoTracks()[0].getSettings().displaySurface === "monitor")
          fault("全屏共享可能录入提词器，请将 LOOP 移至另一块屏幕");
        if (system && !stream.getAudioTracks().length) fault("没有收到系统声音。请重新共享并勾选声音，或启用麦克风");
        resetCrop();
      } else if (key === "mic") {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } else {
        selectPhone(phone);
        stream = await bridge.open(
          phone,
          key.startsWith("camera") ? (front ? "front" : "back") : key.startsWith("phone") ? "screen" : "mic",
          signal,
          (degrees) => {
            if (!signal.aborted && key.startsWith("camera")) setAngles((a) => ({ ...a, [key]: degrees }));
          },
        );
      }
      signal.throwIfAborted();
      const video = stream.getVideoTracks().length ? await preview(stream) : undefined;
      signal.throwIfAborted();
      if (stream.getTracks().some((t) => t.readyState === "ended")) throw Error("已断开，请重新连接");
      const overlay = key === "desktop" && bridge.regionOverlay ? await bridge.regionOverlay().catch(() => undefined) : undefined;
      current.current[key] = { stream, video, controller, restore, overlay, title: name, front };
      stream.getTracks().forEach(
        (t) =>
          (t.onended = () => {
            if (current.current[key]?.controller !== controller) return;
            faultRef.current(name + "已断开，请重新连接", key);
            remove(key);
          }),
      );
      setInputs({ ...current.current });
      return true;
    } catch (e) {
      stop(stream);
      if (restore) await restore().catch(() => {});
      if (!signal.aborted)
        fault(
          name +
            " · " +
            (e instanceof DOMException && e.name === "NotAllowedError"
              ? "已取消或未授权，可重新选择"
              : e instanceof Error
                ? e.message
                : String(e)),
        );
      controller.abort();
    } finally {
      if (controller === pending.current) {
        pending.current = null;
        if (alive.current) setBusy(undefined);
      }
    }
  }
  const frames: Frames = {};
  const tracks: Tracks = {};
  const names: Titles = {};
  const keys = Object.keys(inputs) as Key[];
  for (const key of keys) names[key] = inputs[key]?.title;
  for (const k of pictures(keys)) {
    const input = inputs[k];
    if (input?.video) {
      frames[k] = input.video;
      tracks[k] = input.stream.getVideoTracks()[0];
    }
  }
  for (const k of sounds) {
    const track = inputs[k === "system" ? "desktop" : k]?.stream.getAudioTracks()[0];
    if (track) tracks[k] = track;
  }
  return {
    phone,
    selectPhone,
    names,
    angles,
    cameraFront: inputs[`camera:${phone}`]?.front,
    front,
    setFront,
    system,
    setSystem,
    busy,
    frames,
    tracks,
    setOverlay: (rect: { x: number; y: number; w: number; h: number }) => current.current.desktop?.overlay?.set(rect),
    toggle,
    release,
  };
}

function Meter({ track }: { track: MediaStreamTrack }) {
  const ref = useRef<HTMLMeterElement>(null);
  useEffect(() => {
    const ctx = new AudioContext();
    void ctx.resume();
    const analyser = ctx.createAnalyser();
    ctx.createMediaStreamSource(new MediaStream([track])).connect(analyser);
    const data = new Float32Array(analyser.fftSize);
    const id = setInterval(() => {
      analyser.getFloatTimeDomainData(data);
      let peak = 0;
      for (const sample of data) peak = Math.max(peak, Math.abs(sample));
      if (ref.current) ref.current.value = Math.sqrt(peak);
    }, 80);
    return () => {
      clearInterval(id);
      void ctx.close();
    };
  }, [track]);
  return <meter ref={ref} aria-label="输入电平" min={0} max={1} />;
}

type Adjust = { mix: Mix; update: (patch: Partial<Mix>) => void };

function SourceStyle({ source, mix, update }: { source: Picture; mix: Mix; update: (patch: Partial<Mix>) => void }) {
  const current = view(mix, source);
  const size = Math.round((current.freeSize ?? current.size ?? current.scale ?? 0.29) * 100);
  const change = (patch: Partial<typeof current>) => update(setView(mix, source, patch));
  const move = (x: number, y: number) =>
    change({ pos: { x, y }, mainPos: { x, y } });
  return (
    <details className="rec-source-style">
      <summary>画面设置</summary>
      <label className="rec-row">
        形状
        <select value={current.shape} onChange={(e) => change({ shape: e.target.value as Shape })}>
          {(["原比例", "圆角", "圆形", "方形", "竖屏", "横屏"] as Shape[]).map((shape) => (
            <option key={shape}>{shape}</option>
          ))}
        </select>
      </label>
      <label className="rec-row">
        大小 {size}%
        <input
          type="range"
          min={10}
          max={300}
          value={size}
          onChange={(e) => {
            const value = +e.target.value / 100;
            change({ size: value, scale: value, freeSize: value });
          }}
        />
      </label>
      <div className="rec-row">
        <button className="btn sm" onClick={() => change({ turn: (current.turn + 90) % 360 })}>
          旋转 {current.turn}°
        </button>
        <button className="btn sm" aria-pressed={current.mirror} onClick={() => change({ mirror: !current.mirror })}>
          镜像
        </button>
      </div>
      <div className="rec-position-setting">
        <span>位置</span>
        <div className="rec-position-pad" role="group" aria-label="画面位置">
          {([[0, 0, "左上"], [0.5, 0, "上"], [1, 0, "右上"], [0, 0.5, "左"], [0.5, 0.5, "居中"], [1, 0.5, "右"], [0, 1, "左下"], [0.5, 1, "下"], [1, 1, "右下"]] as [number, number, string][]).map(([x, y, label]) => (
            <button key={label} className="btn sm" type="button" aria-label={`画面位置 ${label}`} onClick={() => move(x, y)}>
              {label === "居中" ? "·" : label.replace("左", "←").replace("右", "→").replace("上", "↑").replace("下", "↓")}
            </button>
          ))}
        </div>
      </div>
      {source.startsWith("camera") || source.startsWith("phone") ? (
        <FramePicker value={current.phoneFrame} change={(phoneFrame) => change({ phoneFrame })} />
      ) : null}
    </details>
  );
}

export function Mixer({
  mix,
  update,
  sources,
  tracks,
  names = {},
}: Adjust & { sources: Source[]; tracks?: Tracks; names?: Titles }) {
  return (
    <>
      {sounds.map(
        (k) =>
          sources.includes(k) && (
            <div key={k} className="rec-gain">
              <div className="rec-row">
                {titleOf(k, names)}
                {tracks?.[k] && <Meter track={tracks[k]} />}
                <span>{Math.round(mix.volume[k] * 100)}%</span>
              </div>
              <input
                type="range"
                aria-label={labels[k] + "音量"}
                min={0}
                max={150}
                value={Math.round(mix.volume[k] * 100)}
                onChange={(e) => update({ volume: { ...mix.volume, [k]: +e.target.value / 100 } })}
              />
            </div>
          ),
      )}
    </>
  );
}

export type Inputs = ReturnType<typeof useInputs>;
export function Sources({
  inputs: i,
  bridge,
  locked,
  area,
  share,
  crop,
  reset,
  ...adjust
}: Adjust & {
  inputs: Inputs;
  bridge: Bridge;
  locked: boolean;
  area?: string;
  share: (region: boolean) => void;
  crop: () => void;
  reset: () => void;
}) {
  const on = (k: Key) => !!i.tracks[k];
  function button(k: Key, caption: string) {
    return (
      <button
        className="rec-source"
        aria-pressed={on(k)}
        disabled={locked || (!!i.busy && i.busy !== k)}
        onClick={() => void i.toggle(k)}
      >
        <span>{caption}</span>
        <span>{i.busy === k ? "取消连接" : locked && on(k) ? "已接入" : on(k) ? "关闭" : "开启"}</span>
      </button>
    );
  }
  const camera = `camera:${i.phone}` as const,
    phoneScreen = `phone:${i.phone}` as const;
  const connected = pictures(Object.keys(i.frames) as Source[]).filter((k) => k !== "desktop");
  const phoneUsed = on("mobile") || connected.length > 0;
  return (
    <>
      {on("desktop") || i.busy === "desktop" ? button("desktop", "电脑屏幕") : <h3>电脑画面</h3>}
      {on("desktop") ? (
        <>
          <div className="rec-note">
            {area} · {i.tracks.system ? "含系统声音" : "无系统声音"}
          </div>
          <SourceStyle source="desktop" {...adjust} />
          {!locked && (
            <div className="rec-row">
              <button className="btn sm" disabled={!!i.busy} onClick={crop}>
                框选区域
              </button>
              <button className="btn sm gh" disabled={locked} onClick={reset}>
                完整画面
              </button>
            </div>
          )}
        </>
      ) : (
        <>
          {connected.length > 0 && i.busy !== "desktop" && !locked && (
            <div className="rec-row rec-add-screen">
              <button className="btn sm" disabled={locked || !!i.busy} onClick={() => share(false)}>
                屏幕或窗口
              </button>
              <button
                className="btn sm"
                disabled={locked || !!i.busy}
                title="先选共享来源，再在预览中拖动框选"
                onClick={() => share(true)}
              >
                框选区域
              </button>
              <span className="rec-note">框选时先选屏幕，再拖动选区</span>
            </div>
          )}
          <label className="rec-row">
            <input
              type="checkbox"
              checked={i.system}
              disabled={locked || !!i.busy}
              onChange={(e) => i.setSystem(e.target.checked)}
            />
            共享时请求系统声音
          </label>
        </>
      )}
      {button("mic", "电脑麦克风")}
      {(!locked || phoneUsed) && <h3>手机机位</h3>}
      {connected.map((k) => (
        <div className="rec-attached" key={k}>
          <div className="rec-source-name">
            <span title={i.names[k]}>{i.names[k]}</span>
            <SourceStyle source={k} {...adjust} />
          </div>
          {!locked && (
            <button
              className="btn sm gh"
              disabled={!!i.busy}
              onClick={() => void i.toggle(k)}
              aria-label={"关闭" + i.names[k]}
            >
              关闭
            </button>
          )}
        </div>
      ))}
      {connected.length > 0 && bridge.phones.length > 1 && !locked && (
        <div className="rec-note">切换下方手机可继续添加机位</div>
      )}
      {locked ? null : bridge.phones.length || phoneUsed ? (
        <>
          <select
            aria-label="录制手机"
            value={i.phone}
            disabled={locked || !!i.busy}
            onChange={(e) => i.selectPhone(e.target.value)}
          >
            {!bridge.phones.some((p) => p.id === i.phone) && <option value={i.phone}>原手机已断开</option>}
            {bridge.phones.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {!on(camera) && (
            <div className="rec-row">
              {button(camera, "摄像头")}
              <select
                value={(i.cameraFront ?? i.front) ? "front" : "back"}
                aria-label="镜头方向"
                disabled={locked || on(camera) || !!i.busy}
                onChange={(e) => i.setFront(e.target.value === "front")}
              >
                <option value="front">前置</option>
                <option value="back">后置</option>
              </select>
            </div>
          )}
          {on(camera) && <div className="rec-note">720p · 关闭后可切换镜头</div>}
          {!on(phoneScreen) && button(phoneScreen, "手机投屏")}
          {button("mobile", "手机麦克风")}
        </>
      ) : (
        <button className="btn" disabled={locked} onClick={bridge.addPhone}>
          接入安卓手机
        </button>
      )}
      <Mixer {...adjust} names={i.names} tracks={i.tracks} sources={Object.keys(i.tracks) as Source[]} />
    </>
  );
}
