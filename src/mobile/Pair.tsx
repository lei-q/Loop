import { useRef, useState } from "react";
import { remote } from "./remote";
import { QrScanner } from "./QrScanner";
import { type CameraProblem, pairingLinkIn } from "./scan";
import { words } from "./Toast";

/**
 * First run: pair with the computer. On the computer, 设置 → 手机 App → 显示二维码 shows a code; scan it
 * here. (No camera, or it will not scan: paste the link under the picture, 「复制链接」, into the box below.)
 */
export function Pair({ onDone }: { onDone: () => void }) {
  const [link, setLink] = useState("");
  const [token, setToken] = useState(() => localStorage.getItem("m-token") ?? "");
  const [name, setName] = useState(() => localStorage.getItem("m-name") ?? "我的手机");
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const tokenBox = useRef<HTMLInputElement>(null);
  const ok = link.trim().startsWith("loop://pair/") && token.trim() !== "";

  const go = async (l = link) => {
    setBusy(true); setErr(null);
    try {
      localStorage.setItem("m-token", token.trim()); localStorage.setItem("m-name", name.trim());
      await remote.pair(l.trim(), token.trim(), name.trim());
      onDone();
    } catch (e) { setErr(words(e)); }
    finally { setBusy(false); }
  };

  const scan = () => { setErr(null); setHint(null); setScanning(true); };

  // A code was read. Loop's: pair at once if the token is there, else ask for the one thing missing. Anyone else's: say so and keep looking.
  const onText = async (text: string) => {
    const l = pairingLinkIn(text);
    if (!l) { setHint("这不是 Loop 的配对二维码，请扫电脑上 设置 → 手机 App 里的那个"); return; }
    setScanning(false); setLink(l);
    if (token.trim()) await go(l); else tokenBox.current?.focus();
  };
  const onProblem = (p: CameraProblem) => {
    setScanning(false);
    setErr(p === "denied" ? "需要相机权限才能扫码。可以在系统设置里给 Loop 打开相机，或者把链接粘贴到下面。"
      : p === "no-camera" ? "没有找到可用的相机，请把链接粘贴到下面。" : "这里不能扫码，请把链接粘贴到下面。");
  };

  if (scanning) {
    return (
      <div className="m-scan" role="dialog" aria-label="扫码配对">
        <QrScanner onText={onText} onProblem={onProblem} />
        <div className="m-scan-ui">
          <p className="m-scan-hint">{hint ?? <>对准电脑上的二维码<br /><span>设置 → 手机 App → 显示二维码</span></>}</p>
          <button className="m-btn" onClick={() => setScanning(false)}>取消</button>
        </div>
      </div>
    );
  }

  return (
    <div className="m-pair">
      <h1>连上你的电脑</h1>
      <p className="dim">Loop 跑在你的电脑上，手机是它的遥控器。在电脑上打开 设置 → 手机 App → 显示二维码，用下面的按钮扫它。</p>
      <label>中继口令（开发阶段）<input ref={tokenBox} type="password" value={token} onChange={(e) => setToken(e.target.value)} autoCapitalize="off" /></label>
      <label>这部手机叫什么<input value={name} onChange={(e) => setName(e.target.value)} /></label>
      {err && <div className="m-err" role="alert">{err}</div>}
      <button className="m-btn pri" disabled={busy} onClick={scan}>{busy ? "等你在电脑上点「允许」…" : "扫码配对"}</button>
      {busy && <p className="dim">电脑上会出现「想和这台电脑配对」，点「允许」。2 分钟内有效。</p>}
      <details className="m-manual">
        <summary>扫不了？粘贴链接</summary>
        <label>配对链接<textarea rows={3} value={link} onChange={(e) => setLink(e.target.value)} placeholder="loop://pair/…" autoCapitalize="off" autoCorrect="off" spellCheck={false} /></label>
        <button className="m-btn" disabled={!ok || busy} onClick={() => go()}>用这个链接配对</button>
      </details>
    </div>
  );
}
