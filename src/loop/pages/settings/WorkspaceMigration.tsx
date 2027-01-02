import { useState } from "react";
import type { Ctx } from "../../LoopApp";
import { getTransport, tauriTransport } from "../../transport";
import { loop, type MigrationImported, type MigrationPreview } from "../../api";
import { SectionHead } from "../../ui/kit";

function Item({ value, label }: { value: number; label: string }) {
  return <div className="migration-stat"><b>{value}</b><span>{label}</span></div>;
}

export function WorkspaceMigration({ ctx }: { ctx: Ctx }) {
  const desktop = getTransport() === tauriTransport;
  const [preview, setPreview] = useState<MigrationPreview | null>(null);
  const [result, setResult] = useState<MigrationImported | null>(null);
  const [busy, setBusy] = useState(false);

  const exportWorkspace = async () => {
    setBusy(true);
    try {
      const saved = await loop.migrationExport();
      if (saved) ctx.toast(`已导出 ${saved.accounts} 个账号的工作区`);
    } catch (e) { ctx.toast(String(e), true); }
    finally { setBusy(false); }
  };

  const chooseImport = async () => {
    setBusy(true);
    setResult(null);
    try {
      setPreview(await loop.migrationPreview());
    } catch (e) { ctx.toast(String(e), true); }
    finally { setBusy(false); }
  };

  const applyImport = async () => {
    if (!preview || !window.confirm("导入会替换这台电脑当前的账号、人设、任务和运营记录，确定继续吗？")) return;
    setBusy(true);
    try {
      const imported = await loop.migrationApply();
      setResult(imported);
      setPreview(null);
      ctx.toast("工作区已导入");
    } catch (e) { ctx.toast(String(e), true); }
    finally { setBusy(false); }
  };

  if (!desktop) return null;
  return <>
    <SectionHead title="迁移工作区" sub="换电脑时带走账号运营数据，登录密钥需要在新电脑重新设置" />
    <section className="card set-card workspace-migration" aria-labelledby="migration-content-title">
      <h3 className="h4" id="migration-content-title">可以带走什么</h3>
      <p className="migration-lead">账号、人设、记忆、日常任务、手机绑定、运营历史和你安装的技能会放进一个迁移包。</p>
      <div className="migration-scope" aria-label="迁移范围">
        <span>账号与人设</span><span>记忆与运营历史</span><span>日常任务与手机绑定</span><span>已安装技能</span>
      </div>
      <p className="migration-note">迁移包不包含模型 API Key、云机密钥、Loop 登录状态或手机里的 App 登录会话。新电脑打开后重新登录 Loop，并重新连接手机即可继续使用。</p>
      <div className="migration-actions">
        <button className="btn pri" disabled={busy} onClick={() => void exportWorkspace()}>{busy ? "处理中…" : "导出工作区"}</button>
        <button className="btn" disabled={busy} onClick={() => void chooseImport()}>导入工作区</button>
      </div>
    </section>
    {preview && <section className="card set-card migration-preview" aria-labelledby="migration-preview-title">
      <h3 className="h4" id="migration-preview-title">确认导入</h3>
      <p className="migration-lead">这份迁移包来自 LOOP {preview.appVersion}，会替换当前工作区中的同类数据。</p>
      <div className="migration-stats">
        <Item value={preview.accounts} label="个账号" />
        <Item value={preview.personas} label="套人设" />
        <Item value={preview.jobs} label="条日常任务" />
        <Item value={preview.memories} label="条记忆" />
        <Item value={preview.phones} label="部手机绑定" />
        <Item value={preview.skills} label="个已安装技能" />
      </div>
      {preview.activeTasks > 0 && <p className="migration-note">迁移包里有 {preview.activeTasks} 条未完成任务。导入后会标记为已停止，需要重新安排。</p>}
      <div className="migration-actions">
        <button className="btn pri" disabled={busy} onClick={() => void applyImport()}>确认导入</button>
        <button className="btn gh" disabled={busy} onClick={() => setPreview(null)}>取消</button>
      </div>
    </section>}
    {result && <section className="card set-card migration-result" aria-live="polite">
      <h3 className="h4">导入完成</h3>
      <p>已恢复 {result.accounts} 个账号、{result.personas} 套人设、{result.jobs} 条日常任务和 {result.memories} 条记忆。</p>
      {result.stoppedTasks > 0 && <p className="migration-note">{result.stoppedTasks} 条迁移时未完成的任务已停止，请从日常任务里重新安排。</p>}
      <p className="migration-note">请重新连接手机。手机里的 App 登录状态仍保留在手机上。</p>
    </section>}
  </>;
}

