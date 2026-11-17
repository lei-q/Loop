import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ago, loop, PhoneFile } from "../api";
import type { Ctx } from "../LoopApp";
import { Sheet } from "./Sheet";

const ICON: Record<string, string> = { image: "🖼", video: "🎬", doc: "📄" };
const size = (n: number) => (n > 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n > 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

/** Send local files to the phone (into 下载/Loop; photos also show in the gallery). */
export async function sendToPhone(ctx: Ctx, serial: string, files: string[]) {
  if (!files.length) return;
  try {
    const out = await loop.filesToPhone(serial, files);
    ctx.toast(`已传到手机 · ${out.length} 个文件 · 在手机「下载/Loop」里`);
  } catch (e) {
    ctx.toast(String(e), true);
  }
}

/**
 * 传文件 (computer ↔ phone): pick or drop files to send; the phone's recent photos, screenshots
 * and downloads, copied to ~/Downloads/Loop with one click.
 */
export function FilesSheet({ ctx, phoneId, onClose }: { ctx: Ctx; phoneId: string; onClose: () => void }) {
  const p = ctx.phones.find((x) => x.id === phoneId);
  const [list, setList] = useState<PhoneFile[] | null>(null);
  const [sel, setSel] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const load = () => p && loop.phoneFiles(p.serial).then(setList).catch((e) => { setList([]); ctx.toast(String(e), true); });
  useEffect(() => { load(); }, [phoneId]);
  // Files dropped anywhere on the window while this sheet is open go to the phone.
  useEffect(() => {
    if (!p) return;
    let un: Promise<() => void>;
    try {
      un = getCurrentWebview().onDragDropEvent((ev) => {
      if (ev.payload.type === "drop" && ev.payload.paths.length) sendToPhone(ctx, p.serial, ev.payload.paths).then(load);
    });
    } catch {
      return; // not inside the app window (dev preview): no file drop
    }
    return () => { un.then((f) => f()).catch(() => {}); };
  }, [p?.serial]);
  if (!p) return null;
  const pick = async () => {
    const r = await open({ multiple: true });
    if (r) { setBusy(true); await sendToPhone(ctx, p.serial, Array.isArray(r) ? r : [r]); setBusy(false); load(); }
  };
  const pull = async (paths: string[]) => {
    setBusy(true);
    try {
      const out = await loop.filesFromPhone(p.serial, paths);
      ctx.toast(`已复制到电脑 · ${out.length} 个文件 · 下载/Loop`);
      if (out[0]) revealItemInDir(out[0]).catch(() => {});
      setSel([]);
    } catch (e) {
      ctx.toast(String(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet icon="⇅" title={`和 ${p.name} 互传文件`} sub="图片、视频、文档都可以 · 文字用 ⌘C / ⌘V" width={720} onClose={onClose}
      foot={<>
        <span className="nt">传到手机的在「下载/Loop」；传到电脑的在「下载/Loop」</span><span className="sp" />
        {sel.length > 0 && <button className="btn pri" disabled={busy} onClick={() => pull(sel)}>复制 {sel.length} 个到电脑</button>}
        <button className="btn gh" onClick={onClose}>关闭</button>
      </>}
    >
      <div className="step">
        <div className="lab">电脑 → 手机</div>
        <div className="addp" style={{ marginTop: 0, padding: 18 }} onClick={pick}>{busy ? "传输中…" : <>把文件拖到这里，或点击选择<small>也可以直接拖到手机画面上</small></>}</div>
      </div>
      <div className="step">
        <div className="lab">手机 → 电脑<small>最近 30 天的照片、截图和下载</small><span style={{ flex: 1 }} /><button className="btn sm gh" onClick={load}>刷新</button></div>
        <div className="flist">
          {list === null && <div className="dim">读取中…</div>}
          {list?.length === 0 && <div className="dim">手机上最近没有新文件</div>}
          {list?.map((f) => {
            const on = sel.includes(f.path);
            return (
              <div key={f.path} className={`fi ${on ? "on" : ""}`} onClick={() => setSel(on ? sel.filter((x) => x !== f.path) : [...sel, f.path])}>
                <span className="ck">{on ? "✓" : ""}</span>
                <span>{ICON[f.kind]}</span>
                <span className="nm">{f.name}<small>{f.path.replace("/sdcard/", "").replace(/\/[^/]+$/, "")}</small></span>
                <span className="dim mono" style={{ fontSize: 11 }}>{size(f.size)}</span>
                <span className="dim" style={{ fontSize: 11 }}>{ago(f.modified * 1000)}</span>
                <button className="btn sm gh" onClick={(e) => { e.stopPropagation(); pull([f.path]); }}>复制到电脑</button>
              </div>
            );
          })}
        </div>
      </div>
    </Sheet>
  );
}
