import { draw, type Frames } from "./drawing";
import {
  material,
  duration,
  sounds,
  pictures,
  isPicture,
  layoutAt,
  layout,
  type Cut,
  type Titles,
  type Clip,
  type Media,
  type Quality,
  type Mix,
  type Source,
  type Take,
  type Ink,
  type Picture,
} from "./model";

export function stop(stream?: MediaStream) {
  stream?.getTracks().forEach((t) => t.stop());
}

export async function preview(stream: MediaStream) {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  await video.play();
  return video;
}

function encode(stream: MediaStream, q: Quality, failed: () => void, final = false) {
  if (!window.MediaRecorder) throw Error("系统不支持录制，请更新桌面 WebView");
  const audio = !!stream.getAudioTracks().length;
  const video = !!stream.getVideoTracks().length;
  const types = video
    ? [
        ...(final ? ["video/mp4;codecs=avc1.420034" + (audio ? ",mp4a.40.2" : "")] : []),
        "video/webm;codecs=vp8" + (audio ? ",opus" : ""),
        "video/webm",
        "video/mp4",
      ]
    : ["audio/webm;codecs=opus", "audio/mp4"];
  const mimeType = types.find((t) => MediaRecorder.isTypeSupported(t));
  if (!mimeType) throw Error("当前系统缺少录制编码器");
  const recorder = new MediaRecorder(stream, {
    mimeType,
    videoBitsPerSecond: q.mbps * 1e6,
    audioBitsPerSecond: 160000,
  });
  const chunks: Blob[] = [];
  let error = false;
  recorder.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data);
  };
  recorder.onerror = () => {
    error = true;
    failed();
  };
  const result = new Promise<void>((resolve) => {
    recorder.onstop = () => resolve();
  });
  recorder.start(1000);
  return async () => {
    if (recorder.state !== "inactive") recorder.stop();
    await result;
    if (error || !chunks.length) throw Error("未录到有效数据，请检查来源或降低清晰度");
    return new Blob(chunks, { type: chunks[0].type || mimeType });
  };
}

export type Tracks = Partial<Record<Source, MediaStreamTrack>>;
export function begin(tracks: Tracks, quality: Quality, mix: Mix, names: Titles, onFail: () => void) {
  const writers: { key: Source; finish: () => Promise<Blob> }[] = [];
  const start = performance.now();
  const ink: Ink[] = [],
    marks: number[] = [];
  const cuts: Cut[] = [{ at: 0, ...layout(mix) }];
  const elapsed = () => performance.now() - start;
  try {
    for (const key of Object.keys(tracks) as Source[]) {
      const track = tracks[key]!;
      if (track.readyState !== "live") throw Error("录制来源已断开");
      writers.push({ key, finish: encode(new MediaStream([track]), quality, onFail) });
    }
  } catch (e) {
    void Promise.allSettled(writers.map((w) => w.finish()));
    throw e;
  }
  return {
    elapsed,
    cuts,
    ink,
    marks,
    async finish() {
      const to = elapsed();
      const media: Media = {};
      await Promise.all(
        writers.map(async (w) => {
          media[w.key] = await w.finish();
        }),
      );
      if (to < 200) throw Error("片段过短，原有内容已保留");
      return { to, media, ink, marks, cuts, names, sources: writers.map((w) => w.key) };
    },
  };
}

function event(el: HTMLMediaElement, name: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const done = () => {
      clearTimeout(timer);
      el.removeEventListener(name, success);
      el.removeEventListener("error", fail);
      signal.removeEventListener("abort", fail);
    };
    function success() {
      done();
      resolve();
    }
    function fail() {
      done();
      reject(signal.aborted ? signal.reason : Error("无法解码素材，请恢复上一版或重录"));
    }
    const timer = setTimeout(fail, 12000);
    el.addEventListener(name, success);
    el.addEventListener("error", fail);
    signal.addEventListener("abort", fail);
  });
}

// Rebuild the scene from the raw tracks for both playback and export. Only the
// output canvas is encoded, so controls and the prompter never enter this mix.
async function load(clip: Clip, signal: AbortSignal, audio?: AudioContext, output?: AudioNode) {
  const files = await material(clip.id);
  const players: HTMLMediaElement[] = [];
  const frames: Frames = {};
  const gains = new Map<keyof Mix["volume"], GainNode>();
  function close() {
    gains.forEach((g) => g.disconnect());
    players.forEach((p) => {
      p.pause();
      URL.revokeObjectURL(p.src);
      p.removeAttribute("src");
      p.load();
    });
  }
  try {
    await Promise.all(
      clip.sources.map(async (k) => {
        const file = files[k];
        if (!file?.size) throw Error("本段缺少素材");
        const sound = sounds.find((s) => s === k);
        const player = document.createElement("video");
        players.push(player);
        player.playsInline = true;
        if (sound && audio && output) {
          const gain = audio.createGain();
          audio.createMediaElementSource(player).connect(gain).connect(output);
          gains.set(sound, gain);
        } else {
          player.muted = true;
          frames[k as keyof Frames] = player;
        }
        const loaded = event(player, "loadeddata", signal);
        player.src = URL.createObjectURL(file);
        await loaded;
        // Chromium may report HAVE_ENOUGH_DATA for a fresh MediaRecorder WebM
        // at t=0 while drawImage still returns transparent pixels. Prime frame 1.
        if (!sound || clip.from > 0) {
          const seek = event(player, "seeked", signal);
          player.currentTime = Math.max(0.001, clip.from / 1000);
          await seek;
        }
      }),
    );
    return { frames, gains, close, play: () => Promise.all(players.map((p) => p.play())) };
  } catch (error) {
    close();
    throw error;
  }
}

// Scrub only the picture tracks. Seeking should neither play sound nor
// substitute the connected camera feed when the playhead stops.
export async function still(clips: Clip[], position: number, signal: AbortSignal) {
  for (const clip of clips) {
    const length = clip.to - clip.from;
    if (position < length || clip === clips[clips.length - 1]) {
      const from = clip.from + Math.min(position, Math.max(0, length - 90));
      const source = await load({ ...clip, from, sources: pictures(clip.sources) }, signal);
      return { ...source, ink: clip.ink, at: from };
    }
    position -= length;
  }
}

type RenderOptions = {
  signal: AbortSignal;
  canvas: HTMLCanvasElement;
  quality: Quality;
  takes: Take[];
  exporting: boolean;
  progress: (ms: number) => void;
  mix?: () => Mix;
  sourceKeys?: Picture[];
};

export async function render({ signal, canvas, quality, takes, exporting, progress, mix, sourceKeys }: RenderOptions) {
  const audio = new AudioContext();
  const dest = audio.createMediaStreamDestination();
  const output = exporting ? dest : audio.destination;
  const items = takes.flatMap((t) =>
    t.clips.map((clip) => ({
      clip: sourceKeys
        ? {
            ...clip,
            sources: clip.sources.filter((source) => {
              if (!isPicture(source)) return true;
              const available = pictures(clip.sources);
              const chosen = available.filter((key) => sourceKeys.includes(key));
              return chosen.length ? chosen.includes(source) : available[0] === source;
            }),
          }
        : clip,
      mix: t.mix,
    })),
  );
  const hasAudio = items.some((i) => i.clip.sources.some((k) => sounds.some((s) => s === k)));
  let stream: MediaStream | undefined, finish: (() => Promise<Blob>) | undefined;
  let failed = false,
    offset = 0;
  let pending: Promise<Awaited<ReturnType<typeof load>>> | undefined;
  const prepare = (clip: Clip) => {
    pending = load(clip, signal, audio, output);
    void pending.catch(() => {});
  };
  try {
    await audio.resume();
    prepare(items[0].clip);
    for (let i = 0; i < items.length; i++) {
      const { clip, mix: original } = items[i];
      const source = await pending!;
      pending = undefined;
      try {
        signal.throwIfAborted();
        if (items[i + 1]) prepare(items[i + 1].clip);
        const paint = (ms: number) => {
          const settings = layoutAt(mix?.() ?? original, clip, ms + clip.from);
          source.gains.forEach((g, k) => {
            g.gain.value = settings.volume[k];
          });
          draw(canvas, source.frames, settings, clip.ink, ms + clip.from);
        };
        paint(0);
        if (exporting && !stream) {
          stream = canvas.captureStream(quality.fps);
          if (hasAudio) stream.addTrack(dest.stream.getAudioTracks()[0]);
          finish = encode(
            stream,
            quality,
            () => {
              failed = true;
            },
            true,
          );
        }
        await source.play();
        const start = performance.now();
        const length = duration([clip]);
        await new Promise<void>((resolve, reject) => {
          const timer = setInterval(() => {
            try {
              signal.throwIfAborted();
              if (failed) throw Error("编码失败，请降低清晰度后重试");
              const elapsed = Math.min(length, performance.now() - start);
              paint(elapsed);
              progress(offset + elapsed);
              if (elapsed >= length) {
                clearInterval(timer);
                resolve();
              }
            } catch (e) {
              clearInterval(timer);
              reject(e);
            }
          }, 1000 / quality.fps);
        });
        offset += length;
      } finally {
        source.close();
      }
    }
    const file = await finish?.();
    finish = undefined;
    return file;
  } finally {
    if (pending)
      void pending.then(
        (p) => p.close(),
        () => {},
      );
    if (finish) await finish().catch(() => {});
    stop(stream);
    stop(dest.stream);
    void audio.close();
  }
}
