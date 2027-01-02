import { useEffect, useRef, useState } from "react";
import { UserError } from "./developerMode";
import { loop, type PhoneView } from "../api";
import { listen } from "../transport";
import { useSound } from "./Sound";

type Caption = { text: string; startMs: number; endMs: number };
const clock = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour12: false });

// Extract representative sentences locally. Keep the original wording and order.
function highlights(rows: Caption[]) {
  const sentences = [...new Set(rows.flatMap(row => row.text.split(/(?<=[。！？!?])/u).map(s => s.trim()).filter(Boolean)))];
  const terms = sentences.map(s => new Set(s.toLowerCase().match(/[a-z0-9]+|[\p{Script=Han}]/gu) ?? []));
  const frequency = new Map<string, number>();
  for (const words of terms) for (const w of words) frequency.set(w, (frequency.get(w) ?? 0) + 1);
  return terms.map((words, index) => ({ index, score: [...words].reduce((sum, w) => sum + (frequency.get(w) ?? 1), 0) / Math.sqrt(words.size || 1) }))
    .sort((a, b) => b.score - a.score).slice(0, 3).sort((a, b) => a.index - b.index).map(row => sentences[row.index]).join(" ");
}

export function SpeechPanel({ phone }: { phone: PhoneView }) {
  const { playing } = useSound();
  const active = playing === phone.serial;
  const [rows, setRows] = useState<Caption[]>([]);
  const [phase, setPhase] = useState<"idle" | "loading" | "running" | "stopping">("idle");
  const [error, setError] = useState("");
  const [summary, setSummary] = useState(false);
  const request = useRef("");
  const busy = phase !== "idle";
  useEffect(() => () => {
    if (request.current) void loop.stopDiagnosis(request.current).catch(() => {});
    request.current = "";
  }, []);
  if (!active && !rows.length && !busy && !error) return null;
  async function start() {
    if (request.current) return;
    const id = crypto.randomUUID();
    request.current = id;
    setError("");
    setPhase("loading");
    setSummary(false);
    let off: (() => void) | undefined;
    try {
      off = await listen<Caption | "ready">("loop://speech/" + id, ({ payload }) => {
        if (request.current !== id) return;
        if (payload === "ready") { setPhase("running"); return; }
        setRows(prior => [...prior, payload].slice(-100));
      });
      if (request.current === id) await loop.phoneSpeech(phone.serial, id);
    } catch (e) {
      if (request.current === id) setError(String(e));
    } finally {
      off?.();
      if (request.current === id) { request.current = ""; setPhase("idle"); }
    }
  }
  async function stop() {
    setPhase("stopping");
    try { await loop.stopDiagnosis(request.current); }
    catch (e) { setError(String(e)); setPhase("running"); }
  }
  const label = phase === "loading" ? "正在加载本地模型" : phase === "running" ? "正在本机转写" : phase === "stopping" ? "正在处理最后一段" : "转写已关闭";
  return <div className="pnl speech-panel">
    <div className="row"><strong role="status">{active ? "电脑播放中 · 手机扬声器静音" : "已停止采集"}</strong><span className="sp"/>
      {busy ? <button className="btn sm" disabled={phase === "stopping"} onClick={stop}>停止转写</button>
        : active && <button className="btn sm" onClick={start}>本地转写</button>}</div>
    <small className="dim">{label} · 仅在本页保留最近 100 段</small>
    {error && <div className="dgn-err" role="alert"><UserError error={error} /></div>}
    {!!rows.length && <>
      <div className="row"><button className="plain" aria-pressed={summary} onClick={() => setSummary(!summary)}>{summary ? "查看时间线" : "提取摘要"}</button></div>
      {summary ? <p>{highlights(rows)}</p> : <div className="speech-lines">{[...rows].reverse().map((line, i) =>
        <div key={i}><time className="dim">{clock(line.startMs)} – {clock(line.endMs)}</time> {line.text}</div>)}</div>}
    </>}
  </div>;
}
