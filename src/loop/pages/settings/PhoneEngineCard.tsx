import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { loop, type PhoneEngineRouteChoice, type PhoneEngineSettingsView, type SettingsView } from "../../api";
import { Toggle } from "../../ui/kit";
import type { Ctx } from "../../LoopApp";

const sources = [["settings", "已配置的供应商"], ["file", "高级：路由 JSON"]] as const;

export function PhoneEngineCard({ st, toast }: { st: SettingsView; toast: Ctx["toast"] }) {
  const [settings, setSettings] = useState<PhoneEngineSettingsView | null>(null);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  // 上方模型编辑器也能更改供应商地址。重新检查已保存路由，不沿用旧地址的确认。
  useEffect(() => {
    let current = true;
    setEditing(false);
    setSettings(null);
    setError("");
    loop.phoneEngineSettings().then((v) => { if (current) setSettings(v); })
      .catch((e) => { if (current) setError(String(e)); });
    return () => { current = false; };
  }, [st.providers]);

  async function save(routes: PhoneEngineRouteChoice | null) {
    setBusy(true);
    setError("");
    try {
      setSettings(await loop.setPhoneEngine(!!routes, routes, !!routes));
      setEditing(false);
      toast(!routes ? "已切回原手机引擎" : settings?.enabled ? "手机执行模型已更新" : "已启用新手机引擎");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const model = settings?.model;
  const edit = () => { setError(""); setEditing(true); };
  return (
    <section className="card set-card" aria-labelledby="phone-engine-title" style={{ overflowWrap: "anywhere" }}>
      <div className="row2" style={{ justifyContent: "space-between" }}>
        <h4 className="h4" id="phone-engine-title" style={{ margin: 0 }}>手机办事</h4>
        <div className="row2">
          <span>新手机引擎（实验）</span>
          <Toggle label="新手机引擎" on={settings?.enabled ?? false} disabled={!settings || busy || editing}
            onChange={(on) => on ? edit() : void save(null)} />
        </div>
      </div>
      <div role="status" style={{ marginTop: 6, fontSize: 12.5 }}>
        {!settings ? (error ? "无法读取设置" : "正在读取设置…")
          : !settings.enabled ? "当前使用原手机引擎"
          : settings.error ? "新手机引擎已开启，配置待修复"
          : model ? `执行模型：${st.providers[model.providerId]?.name || model.providerId} · ${model.model}（${model.screenshots ? "界面文字和截图" : "仅界面文字"}）`
          : `路由 JSON：${settings.routesPath}`}
      </div>
      <p className="dim" style={{ fontSize: 12.5, lineHeight: 1.7, margin: "6px 0" }}>
        只影响这台电脑接下来执行的手机办事，包括配对手机发起的任务。不影响对话、进行中的任务或定时技能。
        需要中途确认或提交订单时，请用原引擎。
      </p>
      {settings?.error && !editing && <p className="down" role="alert">{settings.error}</p>}
      {settings?.enabled && !editing && <button type="button" className="btn sm" disabled={busy} onClick={edit}>更换执行模型</button>}
      {settings && editing && <RouteForm st={st} settings={settings} busy={busy} onSave={save}
        onCancel={() => { setEditing(false); setError(""); }} onError={setError} />}
      {error && <p className="down" role="alert">{error}</p>}
    </section>
  );
}

function RouteForm({ st, settings, busy, onSave, onCancel, onError }: {
  st: SettingsView; settings: PhoneEngineSettingsView; busy: boolean;
  onSave: (routes: PhoneEngineRouteChoice) => void; onCancel: () => void; onError: (message: string) => void;
}) {
  const providers = Object.entries(st.providers).filter(([id, p]) => p.keySet && p.baseUrl.trim() &&
    !st.catalog.some((b) => (b.id === id || b.id === p.builtin) && b.protocol === "anthropic"));
  const [source, setSource] = useState(settings.source);
  const [providerId, setProviderId] = useState(settings.model?.providerId ?? providers[0]?.[0] ?? "");
  const [model, setModel] = useState(settings.model?.model ?? "");
  const [path, setPath] = useState(settings.routesPath ?? "");
  const [screenshots, setScreenshots] = useState(settings.model?.screenshots ?? false);
  const [confirmed, setConfirmed] = useState(false);
  const [picking, setPicking] = useState(false);
  const provider = providers.find(([id]) => id === providerId)?.[1];
  const suggestions = new Set(st.caps.flatMap(({ route }) =>
    route?.provider === providerId && route.protocol === "openai" ? [route.model] : []));
  const fromFile = source === "file";
  const disabled = busy || picking;
  const ready = confirmed && (fromFile ? !!path.trim() : !!provider && !!model.trim());

  function resetConsent() {
    setConfirmed(false);
    setScreenshots(false);
    onError("");
  }

  async function chooseFile() {
    setPicking(true);
    try {
      const file = await open({ multiple: false, filters: [{ name: "模型路由 JSON", extensions: ["json"] }] });
      if (typeof file === "string") { setPath(file); resetConsent(); }
    } catch (e) {
      onError(`无法选择模型路由：${String(e)}`);
    } finally {
      setPicking(false);
    }
  }

  return (
    <form className="form" style={{ marginTop: 12, gridTemplateColumns: "minmax(0, 1fr)" }} onSubmit={(e) => {
      e.preventDefault();
      if (disabled || !ready) return;
      if (fromFile) onSave({ source, path: path.trim() });
      else if (provider) onSave({ source, providerId, model: model.trim(), confirmedBaseUrl: provider.baseUrl, screenshots, shareUiTree: confirmed });
    }}>
      <div className="seg seg-sm" role="group" aria-label="执行模型来源" style={{ justifySelf: "start" }}>
        {sources.map(([id, title]) => <button key={id} type="button" disabled={disabled} aria-pressed={source === id}
          className={source === id ? "on" : ""} onClick={() => { if (source !== id) { setSource(id); resetConsent(); } }}>{title}</button>)}
      </div>
      {fromFile ? <>
        <label htmlFor="phone-engine-routes">模型路由 JSON 文件</label>
        <div className="row2">
          <input id="phone-engine-routes" autoFocus value={path} disabled={disabled} placeholder="文件的绝对路径"
            style={{ flex: 1, minWidth: 0 }} onChange={(e) => { setPath(e.target.value); resetConsent(); }} />
          <button type="button" className="btn sm" disabled={disabled} onClick={() => void chooseFile()}>选择文件</button>
        </div>
      </> : providers.length === 0 ? (
        <div className="dim">请先在上方「用哪个模型」配置兼容 OpenAI Chat Completions 的供应商、接口地址和 API Key。</div>
      ) : <>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))", gap: 10 }}>
          <label>供应商
            <select id="phone-engine-provider" value={provider ? providerId : ""} disabled={disabled} style={{ minWidth: 0 }}
              onChange={(e) => { setProviderId(e.target.value); setModel(""); resetConsent(); }}>
              {!provider && <option value="" disabled>请重新选择供应商</option>}
              {providers.map(([id, p]) => <option key={id} value={id}>{p.name || id}</option>)}
            </select>
          </label>
          <label>执行模型 ID
            <input id="phone-engine-model" autoFocus value={model} disabled={disabled || !provider} list="phone-engine-models"
              placeholder="选择已用模型或输入模型 ID" style={{ minWidth: 0 }}
              onChange={(e) => { setModel(e.target.value); resetConsent(); }} />
            <datalist id="phone-engine-models">{[...suggestions].map((id) => <option key={id} value={id} />)}</datalist>
          </label>
        </div>
        <div className="dim" style={{ fontSize: 12 }}>仅支持 OpenAI Chat Completions 兼容接口。{provider && <>发送至 <bdi className="mono">{provider.baseUrl}</bdi></>}</div>
      </>}
      {(fromFile || provider) && <>
        <label style={{ display: "flex", alignItems: "center" }}>
          <input type="checkbox" id="phone-engine-consent" disabled={disabled} checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
          {fromFile ? "我已核对文件中的模型、地址和共享选项，允许按该配置发送任务、界面文字及可能的截图。" : "允许将任务、界面文字（含输入框内容）和整理结果发给该供应商。"}
        </label>
        {!fromFile && <label style={{ display: "flex", alignItems: "center" }}>
          <input type="checkbox" id="phone-engine-screenshots" disabled={disabled || !model.trim()} checked={screenshots} onChange={(e) => setScreenshots(e.target.checked)} />
          同时允许发送手机截图（请确认模型支持看图）
        </label>}
      </>}
      <div className="row2" style={{ flexWrap: "wrap" }}>
        <button type="submit" className="btn sm" disabled={disabled || !ready}>{settings.enabled ? "确认更换" : "确认开启"}</button>
        <button type="button" className="btn sm gh" disabled={disabled} onClick={onCancel}>取消</button>
        <span className="dim" style={{ fontSize: 12 }}>任务轨迹保存在这台电脑上。</span>
      </div>
    </form>
  );
}
