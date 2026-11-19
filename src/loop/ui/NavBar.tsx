import { useEffect, useRef, useState } from "react";
import { control, KEY } from "../../lib/api";
import { cloudSdk } from "./CloudScreen";
import { loop } from "../api";

/**
 * While a phone is taken over:
 * - a toolbar with 返回 / 主页 / 多任务 (and volume, 电源),
 * - typing goes to the phone: letters and IME results (中文 included) are sent as text,
 *   Backspace / Enter / arrows / Tab / Esc as keys. ⌘C / ⌘V stay the clipboard shortcuts.
 *
 * Cloud phones (WebRTC) take keyboard input and navigation through their own SDK; for them
 * `sdk` is passed and the same buttons call it.
 */
export interface NavTarget {
  serial: string;
  /** vmaos cloud phone code: navigation goes through its WebRTC SDK. */
  cloud?: string | null;
}
type Sdk = { goBack(): void; goHome(): void; goTask(): void; volumeUp(): boolean; volumeDown(): boolean };
const sdkOf = (t: NavTarget): Sdk | null => (t.cloud ? (cloudSdk(t.cloud) as Sdk | null) : null);

const KEYS: Record<string, number> = {
  Backspace: KEY.DEL,
  Enter: KEY.ENTER,
  Tab: 61,
  Delete: 112,
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  Home: 122,
  End: 123,
  PageUp: 92,
  PageDown: 93,
};

function sendKey(serial: string, code: number) {
  control.send([serial], { t: "key", code });
}

// Cloud phones: their SDK when connected, else the adb tunnel (same keys as any phone).
export function navBack(t: NavTarget) { const s = sdkOf(t); s ? s.goBack() : control.send([t.serial], { t: "back" }); }
export function navHome(t: NavTarget) { const s = sdkOf(t); s ? s.goHome() : sendKey(t.serial, KEY.HOME); }
export function navRecents(t: NavTarget) { const s = sdkOf(t); s ? s.goTask() : sendKey(t.serial, KEY.APP_SWITCH); }
function vol(t: NavTarget, up: boolean) { const s = sdkOf(t); if (s) (up ? s.volumeUp() : s.volumeDown()); else sendKey(t.serial, up ? KEY.VOLUME_UP : KEY.VOLUME_DOWN); }

const I = {
  back: <path d="M9 5 4 10l5 5M4 10h9a4 4 0 0 1 0 8h-2" />,
  home: <path d="M3.5 9.5 10 4l6.5 5.5V16a1 1 0 0 1-1 1h-3.5v-4.5h-4V17H4.5a1 1 0 0 1-1-1z" />,
  recents: <><rect x="4" y="4" width="12" height="12" rx="2" /><path d="M7 8h6M7 12h4" /></>,
  volUp: <><path d="M3.5 8h3l4-3.5v11L6.5 12h-3z" /><path d="M14 7.5a3.5 3.5 0 0 1 0 5M16.2 5.5a6.5 6.5 0 0 1 0 9" /></>,
  volDown: <><path d="M3.5 8h3l4-3.5v11L6.5 12h-3z" /><path d="M14 8.5a2 2 0 0 1 0 3" /></>,
  power: <><path d="M10 3.5V10" /><path d="M6.2 5.8a5.5 5.5 0 1 0 7.6 0" /></>,
  kb: <><rect x="2.5" y="5.5" width="15" height="9" rx="1.6" /><path d="M5.5 8.5h1M8.5 8.5h1M11.5 8.5h1M14.5 8.5h0M6.5 11.5h7" /></>,
};

function Ico({ d }: { d: React.ReactNode }) {
  return <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">{d}</svg>;
}

/** 返回 / 主页 / 多任务 / 音量 / 键盘 — shown under a phone the user has taken over. */
export function NavBar({ target, typing, setTyping }: { target: NavTarget; typing: boolean; setTyping: (b: boolean) => void }) {
  const b = (title: string, d: React.ReactNode, on: () => void, active = false) => (
    <button className={`navb ${active ? "on" : ""}`} title={title} onMouseDown={(e) => e.preventDefault()} onClick={on}><Ico d={d} /></button>
  );
  return (
    <div className="navbar">
      {b("返回（Esc / 右键）", I.back, () => navBack(target))}
      {b("主页", I.home, () => navHome(target))}
      {b("多任务", I.recents, () => navRecents(target))}
      <span className="sep" />
      {b("音量 −", I.volDown, () => vol(target, false))}
      {b("音量 +", I.volUp, () => vol(target, true))}
      <button className="navb" title="电源键：亮屏 / 锁屏（右键 = 长按，打开关机菜单）" onMouseDown={(e) => e.preventDefault()}
        onClick={() => loop.phonePower(target.serial).catch(() => {})}
        onContextMenu={(e) => { e.preventDefault(); loop.phonePower(target.serial, true).catch(() => {}); }}><Ico d={I.power} /></button>
      {!target.cloud && <>
        <span className="sep" />
        {b(typing ? "键盘输入中：打字直接进手机（点这里停止）" : "用电脑键盘打字到手机", I.kb, () => setTyping(!typing), typing)}
      </>}
    </div>
  );
}

/**
 * Keyboard → phone (scrcpy phones). A hidden textarea keeps focus so the IME works: committed
 * text (英文、中文、表情) goes as text, editing keys as key events. Cloud phones type through
 * their SDK's own IME input instead.
 */
export function useTypeToPhone(serial: string | undefined, active: boolean) {
  const box = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    if (!serial || !active) return;
    const ta = document.createElement("textarea");
    ta.setAttribute("aria-label", "输入到手机");
    ta.style.cssText = "position:fixed;left:-200px;top:0;width:120px;height:24px;opacity:0;pointer-events:none";
    document.body.appendChild(ta);
    box.current = ta;
    let composing = false;
    const flush = () => {
      const t = ta.value;
      if (t) control.send([serial], { t: "text", text: t });
      ta.value = "";
    };
    const onKey = (e: KeyboardEvent) => {
      if (composing || e.isComposing || e.keyCode === 229) return;
      if (e.metaKey || e.ctrlKey) {
        // ⌘A / Ctrl A: select all on the phone; other shortcuts stay with Loop (⌘C / ⌘V clipboard).
        if (e.key.toLowerCase() === "a") { e.preventDefault(); control.send([serial], { t: "key", code: 29, a: undefined }); }
        return;
      }
      if (e.key === "Escape") { e.preventDefault(); control.send([serial], { t: "back" }); return; }
      const code = KEYS[e.key];
      if (code) { e.preventDefault(); sendKey(serial, code); }
    };
    const onInput = () => { if (!composing) flush(); };
    const onStart = () => { composing = true; };
    const onEnd = () => { composing = false; flush(); };
    ta.addEventListener("keydown", onKey);
    ta.addEventListener("input", onInput);
    ta.addEventListener("compositionstart", onStart);
    ta.addEventListener("compositionend", onEnd);
    ta.focus();
    // Keep focus while typing mode is on (clicks on the phone / toolbar would steal it).
    const keep = (e: FocusEvent) => {
      const t = e.relatedTarget as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      setTimeout(() => ta.isConnected && ta.focus(), 0);
    };
    ta.addEventListener("blur", keep);
    return () => {
      ta.removeEventListener("blur", keep);
      ta.remove();
      box.current = null;
    };
  }, [serial, active]);
}

/**
 * Toolbar + typing for a taken-over phone. Cloud phones type through their SDK's own IME box
 * (hover the screen and type); scrcpy phones through `useTypeToPhone`.
 */
export function TakeoverControls({ serial, cloud }: { serial: string; cloud?: string | null }) {
  const [typing, setTyping] = useState(true);
  useTypeToPhone(cloud ? undefined : serial, typing);
  return <NavBar target={{ serial, cloud }} typing={typing} setTyping={setTyping} />;
}
