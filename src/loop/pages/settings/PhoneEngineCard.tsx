import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { loop, type PhoneEngineSettingsView } from "../../api";
import type { Ctx } from "../../LoopApp";
import { UserError } from "../../ui/developerMode";

/** 开发者入口只管理文件覆盖和关闭；普通模型及其共享权限在 ModelSheet 编辑。 */
export function PhoneEngineCard({ settings, onChange, toast }: {
  settings: PhoneEngineSettingsView; onChange: (next: PhoneEngineSettingsView) => void; toast: Ctx["toast"];
}) {
  const [editing, setEditing] = useState(false);
  const [path, setPath] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const fromFile = settings.enabled && settings.source === "file";

  function changePath(next: string) {
    setPath(next);
    setAcknowledged(false);
    setError("");
  }

  async function chooseFile() {
    setBusy(true);
    try {
      const file = await open({ multiple: false, filters: [{ name: "模型路由 JSON", extensions: ["json"] }] });
      if (typeof file === "string") changePath(file);
    } catch (e) {
      setError(`无法选择模型路由：${String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function save(enabled: boolean) {
    if (busy || (enabled && (!path.trim() || !acknowledged))) return;
    setBusy(true);
    setError("");
    try {
      onChange(await loop.setPhoneEngine(enabled, enabled ? path.trim() : null, enabled && acknowledged));
      setEditing(false);
      setAcknowledged(false);
      toast(enabled ? "已启用手机路由 JSON" : "已关闭新手机引擎，切回兼容路径");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="phone-engine-title" style={{ overflowWrap: "anywhere" }}>
      <h4 className="h4" id="phone-engine-title">手机引擎</h4>
      <div role="status">{!settings.enabled ? "当前使用兼容路径" : fromFile ? `当前使用路由 JSON：${settings.routesPath}` : "当前使用「手机操作」模型"}</div>
      <p className="dim">启用后，JSON 优先于「手机操作」模型。更改只影响新任务，不替换正在执行的任务。</p>
      {!editing ? (
        <div className="row2">
          <button className="btn sm" disabled={busy} onClick={() => { changePath(settings.routesPath ?? ""); setEditing(true); }}>
            {fromFile ? "更换路由 JSON" : "使用路由 JSON"}
          </button>
          {settings.enabled && <button className="btn sm" disabled={busy} onClick={() => void save(false)}>关闭新引擎，切回兼容路径</button>}
        </div>
      ) : (
        <form className="form" onSubmit={(e) => { e.preventDefault(); void save(true); }}>
          <label htmlFor="phone-engine-routes">模型路由 JSON 文件</label>
          <div className="row2">
            <input id="phone-engine-routes" autoFocus value={path} disabled={busy} placeholder="文件的绝对路径"
              style={{ flex: 1, minWidth: 0 }} onChange={(e) => changePath(e.target.value)} />
            <button type="button" className="btn sm" disabled={busy} onClick={() => void chooseFile()}>选择文件</button>
          </div>
          <label className="phone-consent">
            <input type="checkbox" id="phone-file-consent" disabled={busy || !path.trim()} checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
            我已核对文件中的模型、地址和共享选项，允许按该配置发送任务、界面文字及可能的截图。
          </label>
          <div className="row2">
            <button type="submit" className="btn sm pri" disabled={busy || !acknowledged || !path.trim()}>确认并启用 JSON</button>
            <button type="button" className="btn sm gh" disabled={busy} onClick={() => { changePath(""); setEditing(false); }}>取消</button>
          </div>
        </form>
      )}
      {error && <p className="down" role="alert"><UserError error={error} /></p>}
    </section>
  );
}
