import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api, BatchResult, control, KEY } from "../lib/api";

interface Props {
  serials: string[];
  label: (serial: string) => string;
}

export function BatchPanel({ serials, label }: Props) {
  const [busy, setBusy] = useState("");
  const [results, setResults] = useState<BatchResult[]>([]);
  const [shell, setShell] = useState("");
  const [pkg, setPkg] = useState("");
  const [text, setText] = useState("");
  const [remoteDir, setRemoteDir] = useState("/sdcard/DCIM/EchoHand");

  const run = async (name: string, fn: () => Promise<BatchResult[]>) => {
    if (!serials.length) return;
    setBusy(name);
    try {
      setResults(await fn());
    } catch (e) {
      setResults([{ serial: "-", ok: false, output: String(e) }]);
    } finally {
      setBusy("");
    }
  };

  const pickApk = async () => {
    const f = await open({ filters: [{ name: "APK", extensions: ["apk"] }] });
    if (typeof f === "string") run("install", () => api.batchInstall(serials, f));
  };

  const pickFiles = async () => {
    const fs = await open({ multiple: true });
    if (!fs) return;
    const list = Array.isArray(fs) ? fs : [fs];
    run("push", async () => {
      const all: BatchResult[] = [];
      for (const f of list) all.push(...(await api.batchPush(serials, f, remoteDir)));
      return all;
    });
  };

  const disabled = !serials.length || !!busy;
  const ok = results.filter((r) => r.ok).length;

  return (
    <div className="batch">
      <div className="batch-head">
        批量操作 · 已选 <b>{serials.length}</b> 台{busy && <span className="busy"> 执行中：{busy}…</span>}
      </div>

      <div className="row">
        <button disabled={!serials.length} onClick={() => control.send(serials, { t: "key", code: KEY.HOME })}>主页</button>
        <button disabled={!serials.length} onClick={() => control.send(serials, { t: "back" })}>返回</button>
        <button disabled={!serials.length} onClick={() => control.send(serials, { t: "key", code: KEY.APP_SWITCH })}>多任务</button>
        <button disabled={!serials.length} onClick={() => control.send(serials, { t: "key", code: KEY.POWER })}>电源</button>
      </div>
      <p className="hint">按键/文本只发给正在投屏的设备</p>

      <div className="row">
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="输入文本到当前焦点框（支持中文）" />
        <button
          disabled={!serials.length || !text}
          onClick={() => {
            control.send(serials, { t: "text", text });
            setText("");
          }}
        >
          发送
        </button>
      </div>

      <div className="row">
        <input value={pkg} onChange={(e) => setPkg(e.target.value)} placeholder="包名，如 com.ss.android.ugc.aweme" />
        <button disabled={disabled || !pkg} onClick={() => run("launch", () => api.batchLaunch(serials, pkg))}>启动 App</button>
      </div>

      <div className="row">
        <input value={shell} onChange={(e) => setShell(e.target.value)} placeholder="adb shell 命令" />
        <button disabled={disabled || !shell} onClick={() => run("shell", () => api.batchShell(serials, shell))}>执行</button>
      </div>

      <div className="row">
        <button disabled={disabled} onClick={pickApk}>安装 APK…</button>
        <button disabled={disabled} onClick={pickFiles}>推送文件…</button>
        <input className="narrow" value={remoteDir} onChange={(e) => setRemoteDir(e.target.value)} title="推送目标目录" />
      </div>

      <div className="row">
        <button
          className="danger"
          disabled={disabled}
          onClick={() => confirm(`确定重启 ${serials.length} 台设备？`) && run("reboot", () => api.batchReboot(serials))}
        >
          重启
        </button>
      </div>

      {results.length > 0 && (
        <div className="results">
          <div className="results-head">
            结果：{ok}/{results.length} 成功 <button onClick={() => setResults([])}>清空</button>
          </div>
          {results.map((r, i) => (
            <div key={i} className={`result ${r.ok ? "ok" : "fail"}`}>
              <b>{label(r.serial)}</b>
              <pre>{r.output || (r.ok ? "OK" : "失败")}</pre>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
