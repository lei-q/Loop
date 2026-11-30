import { useState } from "react";
import { remote } from "./remote";
import { words } from "./Toast";

/**
 * First run: pair with the computer. On the computer, 设置 → 手机 App → 显示二维码 shows the code; the camera
 * scan is the next step, so for now paste the link under the picture (「复制链接」).
 */
export function Pair({ onDone }: { onDone: () => void }) {
  const [link, setLink] = useState("");
  const [token, setToken] = useState(() => localStorage.getItem("m-token") ?? "");
  const [name, setName] = useState(() => localStorage.getItem("m-name") ?? "我的手机");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ok = link.trim().startsWith("loop://pair/") && token.trim() !== "";

  const go = async () => {
    setBusy(true); setErr(null);
    try {
      localStorage.setItem("m-token", token.trim()); localStorage.setItem("m-name", name.trim());
      await remote.pair(link.trim(), token.trim(), name.trim());
      onDone();
    } catch (e) { setErr(words(e)); }
    finally { setBusy(false); }
  };

  return (
    <div className="m-pair">
      <h1>连上你的电脑</h1>
      <p className="dim">Loop 跑在你的电脑上，手机是它的遥控器。在电脑上打开 设置 → 手机 App → 显示二维码，把下面的链接粘过来。</p>
      <label>配对链接<textarea rows={3} value={link} onChange={(e) => setLink(e.target.value)} placeholder="loop://pair/…" autoCapitalize="off" autoCorrect="off" spellCheck={false} /></label>
      <label>这部手机叫什么<input value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label>中继口令（开发阶段）<input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoCapitalize="off" /></label>
      {err && <div className="m-err" role="alert">{err}</div>}
      <button className="m-btn pri" disabled={!ok || busy} onClick={go}>{busy ? "等你在电脑上点「允许」…" : "配对"}</button>
      {busy && <p className="dim">电脑上会出现「想和这台电脑配对」，点「允许」。2 分钟内有效。</p>}
    </div>
  );
}
