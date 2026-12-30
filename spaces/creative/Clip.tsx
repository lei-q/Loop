import { useEffect, useRef, useState } from "react";

export function timeLabel(t: number) {
  const tenths = Math.round(t * 10);
  return Math.floor(tenths / 600) + ":" + String(Math.floor(tenths / 10) % 60).padStart(2, "0") + "." + (tenths % 10);
}

export function frame(video: HTMLVideoElement, time: number) {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => finish(), 10000);
    function finish(data?: string) {
      clearTimeout(timer);
      video.removeEventListener("seeked", capture);
      if (data) resolve(data);
      else reject(Error("无法读取画面，请改用本地视频。"));
    }
    function capture() {
      try {
        const canvas = document.createElement("canvas");
        const scale = Math.min(1, 1080 / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
        finish(canvas.toDataURL("image/jpeg", 0.88));
      } catch {
        finish();
      }
    }
    video.addEventListener("seeked", capture);
    video.currentTime = time;
  });
}

export type Pick = { label: string; text: string; images: string[]; jump: () => void };
export type Segment = [number, number];
export function Clip({
  src,
  name,
  add,
  close,
  initial,
  restore,
}: {
  src: string;
  name: string;
  add: (pick: Pick) => void;
  close: () => void;
  initial?: Segment;
  restore: (segment: Segment) => void;
}) {
  const player = useRef<HTMLVideoElement>(null);
  const latest = useRef(add);
  latest.current = add;
  const [duration, length] = useState(0);
  const [start, from] = useState(0);
  const [end, to] = useState(0);
  const [preview, loop] = useState(false);
  const [error, fail] = useState("");
  const [busy, preparing] = useState(false);
  const valid = start >= 0 && end <= duration && end > start && Number.isFinite(duration);
  const mark = (first: boolean) => {
    const video = player.current!;
    loop(false);
    video.pause();
    const t = Math.min(duration, Math.round(video.currentTime * 10) / 10);
    if (first) {
      from(t);
      if (t >= end) to(duration);
    } else {
      to(t);
      if (t <= start) from(0);
    }
  };
  function play(a: number, b: number) {
    const video = player.current!;
    video
      .closest("article")
      ?.querySelectorAll("video")
      .forEach((v) => {
        if (v !== video) v.pause();
      });
    from(a);
    to(b);
    video.currentTime = a;
    loop(true);
    video.play().catch(() => {
      loop(false);
      fail("无法预览这段视频");
    });
  }
  useEffect(() => {
    if (!preview) return;
    let id: number;
    function tick() {
      const video = player.current;
      if (!video) return;
      if (video.currentTime >= end || video.ended) {
        video.currentTime = start;
        if (video.paused) void video.play().catch(() => loop(false));
      }
      id = requestAnimationFrame(tick);
    }
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
  }, [preview, start, end]);
  function adjust(first: boolean, value: number) {
    const video = player.current!;
    loop(false);
    video.pause();
    if (first) from(value);
    else to(value);
    if (value >= 0 && value <= duration) video.currentTime = value;
  }
  async function collect() {
    const video = player.current!;
    const previous = video.currentTime;
    video.pause();
    loop(false);
    preparing(true);
    fail("");
    try {
      const images: string[] = [];
      const times = [start, (start + end) / 2, end - Math.min(0.05, (end - start) / 4)];
      for (const t of times) images.push(await frame(video, t));
      if (!player.current) return;
      const label = timeLabel(start) + " – " + timeLabel(end);
      latest.current({
        label,
        text: name + " · " + label + "（仅附起点、中间、末尾三帧，无音频）",
        images,
        jump: () => {
          if (!player.current) return restore([start, end]);
          video.scrollIntoView({ block: "center" });
          play(start, end);
        },
      });
    } catch (e) {
      fail(String(e));
    } finally {
      video.currentTime = previous;
      preparing(false);
    }
  }
  return (
    <div
      className="clip-editor"
      tabIndex={0}
      onKeyDown={(e) => {
        if (!busy && duration && !e.ctrlKey && !e.metaKey && !e.altKey && /^[io]$/i.test(e.key)) {
          e.preventDefault();
          mark(e.key.toLowerCase() === "i");
        }
      }}
    >
      <video
        ref={player}
        src={src}
        crossOrigin="anonymous"
        controls={!busy}
        muted
        playsInline
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          length(d);
          to(d);
          if (initial) {
            e.currentTarget.scrollIntoView({ block: "center" });
            play(...initial);
          }
        }}
        onPause={(e) => {
          if (!e.currentTarget.ended) loop(false);
        }}
        onError={() => fail("视频不可用或不允许读取画面。可选择本地视频再试。")}
      />
      {duration > 0 && Number.isFinite(duration) && (
        <>
          <div className="clip-trim">
            {valid && (
              <span style={{ left: (start / duration) * 100 + "%", right: (1 - end / duration) * 100 + "%" }} />
            )}
            <input
              type="range"
              aria-label="拖动起点"
              aria-valuetext={timeLabel(start)}
              disabled={busy}
              min={0}
              max={duration}
              step=".1"
              value={start}
              onChange={(e) => adjust(true, Math.max(0, Math.min(Number(e.target.value), end - 0.1)))}
            />
            <input
              type="range"
              aria-label="拖动终点"
              aria-valuetext={timeLabel(end)}
              disabled={busy}
              min={0}
              max={duration}
              step=".1"
              value={end}
              onChange={(e) => adjust(false, Math.min(duration, Math.max(Number(e.target.value), start + 0.1)))}
            />
          </div>
          <div className="clip-range">
            <button className="btn sm" disabled={busy} onClick={() => mark(true)}>
              设起点 I
            </button>
            <input
              type="number"
              aria-label="起点秒数"
              step=".1"
              min={0}
              max={duration}
              disabled={busy}
              value={start}
              onChange={(e) => adjust(true, Number(e.target.value))}
            />
            <span>—</span>
            <input
              type="number"
              aria-label="终点秒数"
              step=".1"
              min={0}
              max={duration}
              disabled={busy}
              value={end}
              onChange={(e) => adjust(false, Number(e.target.value))}
            />
            <button className="btn sm" disabled={busy} onClick={() => mark(false)}>
              设终点 O
            </button>
            <button
              className="btn sm"
              disabled={!valid || busy}
              onClick={() => (preview ? player.current?.pause() : play(start, end))}
            >
              {preview ? "停止预览" : "循环预览"}
            </button>
            <button className="btn sm pri" disabled={!valid || busy} onClick={collect}>
              {busy ? "取帧中…" : "引用片段"}
            </button>
          </div>
        </>
      )}
      <div className="clip-info">
        {error ||
          (duration > 0
            ? valid
              ? "已选 " + timeLabel(start) + " – " + timeLabel(end) + " · 引用时间段和 3 帧画面"
              : "终点须晚于起点且不超过视频时长"
            : "正在读取视频…")}
        <button className="btn gh sm" disabled={busy} onClick={close}>
          收起视频
        </button>
      </div>
    </div>
  );
}
