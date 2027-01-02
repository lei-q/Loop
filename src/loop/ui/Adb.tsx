import { useEffect, useState } from "react";
import { listen } from "../transport";
import { open as pickFile } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AdbState, loop } from "../api";
import { Sheet } from "./Sheet";
import { Icon } from "./icons";
import { UserError } from "./developerMode";

/** Live adb state (`loop://adb` events from the checker / installer). */
export function useAdb(): [AdbState | null, (s: AdbState) => void] {
  const [s, setS] = useState<AdbState | null>(null);
  useEffect(() => {
    loop.adbState().then(setS).catch(() => {});
    const un = listen<AdbState>("loop://adb", (e) => setS(e.payload));
    return () => { un.then((u) => u()).catch(() => {}); };
  }, []);
  return [s, setS];
}

const mb = (n: number | null | undefined) => (n == null ? "—" : `${(n / 1048576).toFixed(1)} MB`);
const STEP: Record<string, string> = { download: "下载", extract: "解压", verify: "检查能否运行" };
export const busy = (s: AdbState | null) => !!s && ["downloading", "extracting", "verifying"].includes(s.phase);

export function Progress({ s }: { s: AdbState }) {
  const pct = s.total && s.downloaded != null ? Math.round((s.downloaded / s.total) * 100) : null;
  const label = s.phase === "downloading" ? (pct != null ? `${pct}%` : "下载中…") : s.phase === "extracting" ? "解压中…" : "检查能否运行…";
  return (
    <div className="upd-prog">
      <div className="bar"><div className={pct == null || s.phase !== "downloading" ? "ind" : ""} style={pct != null && s.phase === "downloading" ? { width: `${pct}%` } : undefined} /></div>
      <div className="meta">
        <b className="mono">{label}</b>
        {s.phase === "downloading" && <span className="mono dim">{mb(s.downloaded)}{s.total ? ` / ${mb(s.total)}` : ""}</span>}
        <span style={{ flex: 1 }} />
        {s.phase === "downloading" && <button className="btn sm gh" onClick={() => loop.adbCancel()}>取消</button>}
      </div>
    </div>
  );
}

/** Pick an adb file (or its platform-tools folder) by hand. */
async function pickAdb(onToast: (m: string, bad?: boolean) => void) {
  const f = await pickFile({ multiple: false, directory: false, title: "选择 adb 文件（platform-tools 文件夹里的 adb）" }).catch(() => null);
  if (!f) return;
  try {
    const r = await loop.adbUse(String(f));
    onToast(`已使用 ${r.path}`);
  } catch (e) { onToast(String(e), true); }
}

/** The same install, by hand: download → unzip → put it where Loop looks (or pick the file) → check. */
function ManualSteps({ s, onToast }: { s: AdbState; onToast: (m: string, bad?: boolean) => void }) {
  const [checking, setChecking] = useState(false);
  const home = s.installDir.replace(/[\\/]platform-tools$/, "");
  const mac = s.os === "darwin";
  const win = s.os === "windows";
  const pick = () => pickAdb(onToast);
  const recheck = async () => {
    setChecking(true);
    try {
      const r = await loop.adbCheck();
      onToast(r.phase === "found" ? `找到了 adb ${r.version ?? ""}` : "还是没找到 adb，看看第 3 步放对位置没有", r.phase !== "found");
    } finally { setChecking(false); }
  };
  return (
    <ol className="adb-steps">
      <li>
        <b>下载 platform-tools</b>（Android 官方的 adb 工具包，免费）
        <div className="acts">
          <button className="btn sm" onClick={() => openUrl(s.urls[0])}>从 Google 下载</button>
          {s.urls[1] && <button className="btn sm gh" onClick={() => openUrl(s.urls[1])}>Google 打不开？从腾讯镜像下载</button>}
        </div>
      </li>
      <li>
        <b>解压</b>下载的 zip，得到一个 <span className="mono">platform-tools</span> 文件夹
        <div className="dim">{mac ? "双击 zip 就会解压" : win ? "右键 zip，选择「全部解压缩」" : "unzip platform-tools-latest-linux.zip"}</div>
      </li>
      <li>
        <b>把整个 platform-tools 文件夹放进</b> <span className="mono">{home}</span>
        <div className="acts">
          <button className="btn sm" onClick={() => loop.adbOpenDir().catch((e) => onToast(String(e), true))}>打开这个文件夹</button>
          <button className="btn sm gh" onClick={pick}>或者：直接选择 adb 文件…</button>
        </div>
      </li>
      {mac && (
        <li>
          如果提示「无法打开 adb，因为无法验证开发者」，打开 <b>系统设置中的隐私与安全性</b>，在下方点「仍要打开」
        </li>
      )}
      {win && (
        <li>
          用 USB 线连手机却认不出来时，装一下手机厂商的 USB 驱动（或 Google USB Driver）；WiFi 连接和云机不需要
        </li>
      )}
      <li>
        <b>重新检查</b>
        <div className="acts"><button className="btn sm pri" disabled={checking} onClick={recheck}>{checking ? "检查中…" : "重新检查"}</button></div>
      </li>
    </ol>
  );
}

/**
 * 「安装 adb」: opened from
 * 设置 → adb. Closing it keeps any download going; it won't open by itself again.
 */
export function AdbSheet({ onClose, onToast }: { onClose: () => void; onToast: (m: string, bad?: boolean) => void }) {
  const [s] = useAdb();
  const [manual, setManual] = useState(false);
  const close = () => {
    if (s && s.phase !== "found") loop.adbDismiss(true).catch(() => {});
    onClose();
  };
  if (!s) return null;
  const found = s.phase === "found";
  const failed = s.phase === "error";
  const showManual = manual || failed;
  return (
    <Sheet icon="⌁" title={found ? "adb 已就绪" : "安装 adb"} sub="Loop 通过 adb 连接和操作手机" width={620} onClose={close}
      foot={<>
        <span className="dim" style={{ fontSize: 12, marginRight: "auto" }}>{found ? "" : "关掉也没关系，以后在设置中还能安装 adb"}</span>
        {!found && !busy(s) && <button className="btn" onClick={() => loop.adbInstall()}>{failed ? "再试一次自动安装" : "自动安装"}</button>}
        <button className={`btn ${found ? "pri" : "gh"}`} onClick={close}>{found ? "完成" : "关闭"}</button>
      </>}>
      <div className="adb-sheet">
        {s.phase === "checking" && <p className="dim">正在检查这台电脑上的 adb…</p>}
        {found && (
          <div className="adb-ok">
            <span className="up"><Icon name="check" size={14}/></span>
            <div><div>adb {s.version}</div><div className="dim mono" style={{ fontSize: 12 }}>{s.path}</div></div>
            <button className="btn sm gh" style={{ marginLeft: "auto" }} onClick={() => pickAdb(onToast)}>换一个 adb…</button>
          </div>
        )}
        {(s.phase === "missing" || s.phase === "idle") && (
          <p>这台电脑上还没有 adb。点「自动安装」，Loop 会下载 Android 官方最新的稳定版（约 16 MB），装到 <span className="mono">{s.installDir}</span>，不需要管理员权限。</p>
        )}
        {busy(s) && (
          <>
            <p>正在安装 Android 官方最新的稳定版 adb，装到 <span className="mono">{s.installDir}</span></p>
            <Progress s={s} />
          </>
        )}
        {failed && (
          <div className="adb-err">
            自动安装没成功（卡在「{STEP[s.failedStep ?? ""] ?? "安装"}」）：<UserError error={s.error} />
            <div className="dim" style={{ marginTop: 4 }}>可以再试一次，或者按下面的步骤自己装，几分钟就好。</div>
          </div>
        )}
        {!found && !busy(s) && !failed && !manual && (
          <button className="btn sm gh" style={{ marginTop: 10 }} onClick={() => setManual(true)}>我想自己安装</button>
        )}
        {!found && showManual && <ManualSteps s={s} onToast={onToast} />}
      </div>
    </Sheet>
  );
}

/** 设置 → adb: what is in use, check again, install, or pick a file. */
export function AdbCard({ onOpen }: { onOpen: () => void }) {
  const [s] = useAdb();
  const [checking, setChecking] = useState(false);
  const SRC: Record<string, string> = { loop: "Loop 安装的", custom: "你指定的", system: "系统里的" };
  return (
    <div className="card set-card">
      <h4 className="h4">环境检查 · adb<span className="dim" style={{ fontSize: 12, fontWeight: 400, marginLeft: 8 }}>Loop 启动时自动检查、自动安装</span></h4>
      <div className="row2">
        {s?.phase === "found" ? (
          <span><span className="up">已就绪</span> · {SRC[s.source ?? "system"]} adb {s.version}<div className="dim mono" style={{ fontSize: "var(--text-xs)" }}>{s.path}</div></span>
        ) : busy(s) ? (
          <span className="dim">正在安装…</span>
        ) : s?.phase === "checking" ? (
          <span className="dim">检查中…</span>
        ) : (
          <span className="down">{s?.phase === "error" ? "安装没成功" : "没有找到 adb"} · 连不上手机</span>
        )}
        <span style={{ flex: 1 }} />
        <button className="btn" disabled={checking || busy(s)} onClick={async () => { setChecking(true); try { await loop.adbCheck(); } finally { setChecking(false); } }}>重新检查</button>
        {s?.phase !== "found" && <button className="btn pri" onClick={() => { loop.adbDismiss(false).catch(() => {}); onOpen(); if (!busy(s)) loop.adbInstall(); }}>安装 adb</button>}
        {s?.phase === "found" && <button className="btn gh" onClick={onOpen}>更换</button>}
      </div>
      {busy(s) && s && <div style={{ marginTop: 10 }}><Progress s={s} /></div>}
      <div className="src">adb 是电脑连手机的工具，装好 Loop 就会自动检查，没有会自动下载 Android 官方的稳定版到 {s?.installDir ?? "~/.loop/platform-tools"}，一般不用管。只有手机连不上、或想换成自己的 adb 时才来这里「重新检查 / 更换」。</div>
    </div>
  );
}

/**
 * 首次使用: adb's state in one line where the phone is being connected, only while it isn't
 * ready (missing / installing / failed). `onOpen` opens 安装 adb for doing it by hand.
 */
export function AdbInline({ onOpen }: { onOpen: () => void }) {
  const [s] = useAdb();
  const [checking, setChecking] = useState(false);
  if (!s || s.phase === "found") return null;
  const recheck = async () => { setChecking(true); try { await loop.adbCheck(); } catch { /* the event says */ } finally { setChecking(false); } };
  return (
    <div className={`adb-inl ${s.phase === "error" || s.phase === "missing" || s.phase === "idle" ? "bad" : ""}`}>
      <div className="row2">
        <span className="adb-inl-t">
          {s.phase === "checking" ? "正在检查这台电脑上的 adb…"
            : busy(s) ? "正在安装 adb（Loop 用它连手机），装好后手机会自动出现在下面"
            : s.phase === "error" ? <>adb 自动安装没成功（卡在「{STEP[s.failedStep ?? ""] ?? "安装"}」）：<UserError error={s.error} /></>
            : "这台电脑上还没有 adb：Loop 要用它连手机（USB 和 Wi‑Fi 都要；云手机也要）"}
        </span>
        <span style={{ flex: 1 }} />
        {!busy(s) && s.phase !== "checking" && <button className="btn sm pri" onClick={() => { loop.adbDismiss(false).catch(() => {}); loop.adbInstall().catch(() => {}); }}>{s.phase === "error" ? "再试一次" : "自动安装"}</button>}
        {!busy(s) && <button className="btn sm" disabled={checking || s.phase === "checking"} onClick={recheck}>{checking ? "检查中…" : "重新检查"}</button>}
        <button className="btn sm gh" onClick={onOpen}>自己装…</button>
      </div>
      {busy(s) && <div style={{ marginTop: 10 }}><Progress s={s} /></div>}
    </div>
  );
}
