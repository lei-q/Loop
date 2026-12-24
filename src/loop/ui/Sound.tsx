import { useSyncExternalStore } from "react";
import { invoke } from "../transport";
import type { Ctx } from "../LoopApp";
import { I, Ico, ToolBtn } from "./icons";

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

export async function setSound(ctx: Pick<Ctx, "toast">, serial: string | null, name?: string) {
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

function soundTitle(mine: boolean, wait: boolean) {
  return wait ? "正在切换声音…" : mine ? "正在电脑上播放 · 点一下停止，声音回到手机上" : "把手机的声音放到电脑上（Android 11 及以上）";
}

/** The floating window shares the audio store owned by the main window. */
export function SoundIcon({ playing, busy, toggle }: { playing: boolean; busy: boolean; toggle: () => void }) {
  return (
    <button type="button" className={`ibtn ${playing ? "on" : ""} ${busy ? "wait" : ""}`}
      title={soundTitle(playing, busy)} disabled={busy} onClick={toggle}>
      <Ico d={playing ? I.soundOn : I.sound} size={16} />
    </button>
  );
}

export function SoundButton({ ctx, serial, name }: { ctx: Pick<Ctx, "toast">; serial: string; name: string }) {
  const { playing, busy } = useSound();
  const mine = playing === serial;
  const wait = busy === serial;
  return <ToolBtn icon={mine ? I.soundOn : I.sound} label={wait ? "切换中" : mine ? "正在听" : "声音"}
    title={soundTitle(mine, wait)} on={mine} disabled={wait} onClick={() => setSound(ctx, mine ? null : serial, name)} />;
}
