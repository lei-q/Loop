import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Ctx } from "../LoopApp";

/**
 * 手机声音在电脑上播放: one phone at a time. A small store shared by every「声音」button
 * (手机 → 设备, 画中画); while something plays it checks every 3 s whether the stream ended by
 * itself (phone unplugged…) and says why.
 */
let playing: string | null = null;
let busy: string | null = null;
const subs = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let onError: ((e: string) => void) | null = null;
const changed = () => subs.forEach((f) => f());
const snapshot = () => `${playing ?? ""}|${busy ?? ""}`;

async function poll() {
  try {
    const s = await invoke<{ serial: string | null; error: string | null }>("loop_audio_state");
    if (s.serial !== playing) { playing = s.serial; changed(); }
    if (s.error) onError?.(`手机声音停了：${s.error}`);
  } catch { /* not in the app */ }
  if (!playing && timer) { clearInterval(timer); timer = null; }
}

export async function setSound(ctx: Ctx, serial: string | null, name?: string) {
  onError = (e) => ctx.toast(e, true);
  busy = serial ?? playing;
  changed();
  try {
    await invoke("loop_audio", { serial });
    playing = serial;
    if (serial) ctx.toast(`正在电脑上播放 ${name ?? "手机"} 的声音 · 手机自己的喇叭会静音`);
    if (serial && !timer) timer = setInterval(poll, 3000);
  } catch (e) {
    playing = null;
    ctx.toast(String(e), true);
  } finally {
    busy = null;
    changed();
  }
}

export function useSound(): { playing: string | null; busy: string | null } {
  const s = useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, snapshot);
  const [p, b] = s.split("|");
  return { playing: p || null, busy: b || null };
}

/** 🔊 for one phone: on → its sound plays here (any other phone's stops); off → back to the phone. */
export function SoundButton({ ctx, serial, name, small }: { ctx: Ctx; serial: string; name: string; small?: boolean }) {
  const { playing: on, busy: b } = useSound();
  const mine = on === serial;
  return (
    <button className={`btn ${small ? "sm" : ""} ${mine ? "pri" : "gh"}`} disabled={b === serial}
      title={mine ? "点一下停止，声音回到手机上" : "把手机的声音放到电脑上（Android 11 及以上）"}
      onClick={() => setSound(ctx, mine ? null : serial, name)}>
      {b === serial ? "…" : mine ? "🔊 正在听" : "🔈 声音"}
    </button>
  );
}
