import React, { useEffect } from "react";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { loop } from "../api";
import type { Ctx } from "../LoopApp";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { sendToPhone } from "./Files";
import { I, ToolBtn } from "./icons";
import { SoundButton } from "./Sound";

/** Computer → phone: paste the computer's clipboard into the focused field on the phone. */
export async function pasteToPhone(ctx: Ctx, serial: string) {
  try {
    const t = await readText();
    if (!t) return ctx.toast("电脑剪贴板里没有文字", true);
    await loop.clipToPhone(serial, t, true);
    ctx.toast(`已粘贴到手机 · ${t.length} 个字`);
  } catch (e) {
    ctx.toast(String(e), true);
  }
}

/** Phone → computer: copy the phone's selection (or what it last copied) to the computer. */
export async function copyFromPhone(ctx: Ctx, serial: string) {
  try {
    const t = (await loop.clipFromPhone(serial, true)) ?? (await loop.clipFromPhone(serial, false));
    if (!t) return ctx.toast("手机剪贴板里没有文字：先在手机上选中或复制", true);
    await writeText(t);
    ctx.toast(`已复制到电脑 · ${t.length > 24 ? t.slice(0, 24) + "…" : t}`);
  } catch (e) {
    ctx.toast(String(e), true);
  }
}

/** The paste / copy modifier as this computer calls it (⌘ on a Mac, Ctrl elsewhere). */
export const MOD = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent) ? "⌘" : "Ctrl ";

/** What to tell someone who has just taken a phone over: how to tap, type and paste. */
export const TAKEOVER_HINT = `你在接管：直接在画面上点和滑，右键返回；电脑键盘可以直接打字，中文请用 ${MOD}V 粘贴（或点「粘贴」），${MOD}C 把手机上选中的字复制回电脑。`;

/**
 * While the user has taken over a phone: ⌘V / Ctrl V pastes the computer's clipboard into it,
 * ⌘C / Ctrl C copies the phone's selection to the computer. Ignored while typing in a field.
 */
export function useClipKeys(ctx: Ctx, serial: string | undefined, active: boolean) {
  useEffect(() => {
    if (!serial || !active) return;
    const k = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
      const el = e.target as HTMLElement;
      const phoneBox = el?.getAttribute?.("aria-label") === "输入到手机"; // typing into the phone
      const tag = el?.tagName;
      if (!phoneBox && (tag === "INPUT" || tag === "TEXTAREA" || el?.isContentEditable)) return;
      if (window.getSelection()?.toString()) return; // copying text from Loop itself
      const key = e.key.toLowerCase();
      if (key === "v") { e.preventDefault(); pasteToPhone(ctx, serial); }
      if (key === "c") { e.preventDefault(); copyFromPhone(ctx, serial); }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [serial, active]);
}

/** How long a taken-over phone may sit untouched before it goes back to Loop (Loop is paused the whole time). */
export const TAKEOVER_IDLE_MS = 5 * 60 * 1000;

/**
 * Taking a phone over pauses Loop on it, and people forget to hand it back. After {@link TAKEOVER_IDLE_MS} with no
 * touch, scroll or key on the phone's picture or its tools, it goes back to Loop (and the user is told). Activity
 * elsewhere in the app does not count: the phone is what stays paused.
 */
export function useIdleRelease(ctx: Ctx, phoneId: string | undefined, active: boolean) {
  useEffect(() => {
    if (!phoneId || !active) return;
    let timer = 0;
    const arm = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        loop.takeover(phoneId, false)
          .then(() => ctx.toast("接管 5 分钟没有操作，已交还给 Loop"))
          .catch((e) => ctx.toast(String(e), true));
      }, TAKEOVER_IDLE_MS);
    };
    const touch = (e: Event) => { if ((e.target as Element | null)?.closest?.(".phone, .tools")) arm(); };
    arm();
    const evs = ["pointerdown", "pointermove", "wheel"] as const;
    evs.forEach((n) => window.addEventListener(n, touch, true));
    window.addEventListener("keydown", arm, true);
    return () => {
      window.clearTimeout(timer);
      evs.forEach((n) => window.removeEventListener(n, touch, true));
      window.removeEventListener("keydown", arm, true);
    };
  }, [phoneId, active]);
}

/**
 * While taking over: files dropped onto the window go to that phone (images also land in its
 * gallery). `stage` gets a highlight while files hover.
 */
export function useDropToPhone(ctx: Ctx, phoneId: string | undefined, active: boolean, stage?: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!phoneId || !active) return;
    let un: Promise<() => void>;
    try {
      un = getCurrentWebview().onDragDropEvent((ev) => {
      const t = ev.payload.type;
      stage?.current?.classList.toggle("drop", t === "over" || t === "enter");
      if (t === "drop" && ev.payload.paths.length) sendToPhone(ctx, phoneId, ev.payload.paths);
    });
    } catch {
      return; // not inside the app window (dev preview): no file drop
    }
    return () => { un.then((f) => f()).catch(() => {}); stage?.current?.classList.remove("drop"); };
  }, [phoneId, active]);
}

/** The two buttons, for a phone being taken over. */
/**
 * The tools under a phone, as one strip of line icons: 传文件 · 声音 · (taken) 粘贴 / 复制 ·
 * (not taken) 电源 · 重启. While taken, 电源 lives in the navigation bar instead.
 */
export function PhoneTools({ ctx, serial, name, phoneId, taken, sound = true, power, onReboot }: {
  ctx: Ctx; serial: string; name: string; phoneId?: string; taken: boolean;
  sound?: boolean; power?: boolean; onReboot?: () => void;
}) {
  return (
    <div className="tools">
      {phoneId && <ToolBtn icon={I.files} label="传文件" title="图片、视频、文档：拖到手机画面上，或在这里选" onClick={() => ctx.files(phoneId)} />}
      {sound && <SoundButton ctx={ctx} serial={serial} name={name} />}
      {taken && <>
        <ToolBtn icon={I.paste} label="粘贴" title={`${MOD}V：把电脑剪贴板粘贴到手机正在输入的地方`} onClick={() => pasteToPhone(ctx, serial)} />
        <ToolBtn icon={I.copy} label="复制" title={`${MOD}C：把手机上选中（或刚复制）的文字复制到电脑`} onClick={() => copyFromPhone(ctx, serial)} />
      </>}
      {power && !taken && <ToolBtn icon={I.power} label="电源" title="电源键：亮屏 / 锁屏（接管后在导航栏里也有）" onClick={() => loop.phonePower(serial).catch((e) => ctx.toast(String(e), true))} />}
      {onReboot && <ToolBtn icon={I.reboot} label="重启" title="重启这部手机，大约 1 分钟" onClick={onReboot} />}
    </div>
  );
}
