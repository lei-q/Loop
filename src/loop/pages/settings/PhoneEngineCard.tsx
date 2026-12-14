import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { loop, type PhoneEngineSettingsView } from "../../api";
import { Toggle } from "../../ui/kit";
import type { Ctx } from "../../LoopApp";

export function PhoneEngineCard({ toast }: { toast: Ctx["toast"] }) {
  const [settings, setSettings] = useState<PhoneEngineSettingsView | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    loop.phoneEngineSettings().then((v) => { if (current) setSettings(v); })
      .catch((e) => { if (current) setError(String(e)); });
    return () => { current = false; };
  }, []);

  function edit() {
    setError("");
    setDraft(settings?.routesPath ?? "");
  }

  async function chooseFile() {
    setBusy(true);
    setError("");
    try {
      const file = await open({ multiple: false, filters: [{ name: "模型路由 JSON", extensions: ["json"] }] });
      if (typeof file === "string") setDraft(file);
    } catch (e) {
      setError(`无法选择模型路由：${String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function save(enabled: boolean) {
    setBusy(true);
    setError("");
    try {
      setSettings(await loop.setPhoneEngine(enabled, enabled ? draft?.trim() || null : null, enabled));
      setDraft(null);
      toast(enabled ? "已启用新手机引擎" : "已切回原手机引擎");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card set-card" aria-labelledby="phone-engine-title">
      <div className="row2" style={{ justifyContent: "space-between", gap: 12 }}>
        <h4 id="phone-engine-title" className="h4" style={{ margin: 0 }}>新手机引擎（实验）</h4>
        <Toggle label="新手机引擎" on={settings?.enabled ?? false} disabled={!settings || busy || draft !== null}
          onChange={(on) => on ? edit() : void save(false)} />
      </div>
      <div className="src" role="status">
        {settings ? settings.enabled ? settings.error ? "已开启，配置待修复" : "已开启" : "已关闭，使用原引擎" : error ? "无法读取设置" : "正在读取设置…"}
      </div>
      <p className="dim" style={{ fontSize: 12.5, lineHeight: 1.7 }}>
        只影响此电脑接下来执行的手机办事，包括配对手机发起的任务。不影响正在执行的任务、对话或定时技能。
        实验引擎不适合需要中途确认或提交订单的任务。
      </p>
      {draft === null && settings?.enabled && (
        <button type="button" className="btn sm" disabled={busy} onClick={edit}>更换模型路由</button>
      )}
      {draft !== null && (
        <form className="form" onSubmit={(e) => { e.preventDefault(); if (!busy && draft.trim()) void save(true); }}>
          <label htmlFor="phone-engine-routes">模型路由 JSON 文件</label>
          <div className="row2" style={{ gap: 8 }}>
            <input id="phone-engine-routes" autoFocus value={draft} disabled={busy} placeholder="文件的绝对路径"
              style={{ flex: 1, minWidth: 0 }} onChange={(e) => { setDraft(e.target.value); setError(""); }} />
            <button type="button" className="btn sm" disabled={busy} onClick={() => void chooseFile()}>选择文件</button>
          </div>
          <p className="dim" style={{ fontSize: 12.5, lineHeight: 1.7 }}>
            按路由配置，手机截图和界面文字可能发给你选择的模型服务。请确认该服务可以处理这些内容后再继续。任务轨迹保存在这台电脑上。
          </p>
          <div className="row2" style={{ gap: 8 }}>
            <button type="submit" className="btn sm" disabled={busy || !draft.trim()}>{settings?.enabled ? "确认更换" : "确认开启"}</button>
            <button type="button" className="btn sm gh" disabled={busy} onClick={() => { setDraft(null); setError(""); }}>取消</button>
          </div>
        </form>
      )}
      {(error || settings?.error) && <p className="down" role="alert">{error || settings?.error}</p>}
    </section>
  );
}
