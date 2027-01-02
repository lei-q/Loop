import { useEffect, useState } from "react";
import { CapView, loop, PhoneEngineSettingsView, SettingsView } from "../../api";
import { CodexRuntime } from "../../ui/CodexRuntime";
import { ModelSheet } from "../../ui/ModelSheet";
import { getTransport, tauriTransport } from "../../transport";
import { PhoneEngineCard } from "./PhoneEngineCard";
import { IdleLearningCard } from "./IdleLearningCard";
import { SectionHead } from "../../ui/kit";
import type { Ctx } from "../../LoopApp";
import { userFacingError } from "../../ui/userFacing";
import { DeveloperDetails, useDeveloperMode } from "../../ui/developerMode";

const primary = ["chat", "phone", "computer", "reply", "caption", "sma_text", "sma_vision", "sma_image"] as const;
const labels = {
  chat: "对话与规划", phone: "手机操作", computer: "电脑任务", reply: "写回复", caption: "写文案",
  sma_text: "SMA 文本与分析", sma_vision: "SMA 视觉识别", sma_image: "SMA 图片生成",
};

export function General({ ctx }: { ctx: Ctx }) {
  const desktop = getTransport() === tauriTransport;
  const [section, setSection] = useState("模型配置");
  const developerMode = useDeveloperMode();
  useEffect(() => { if (!developerMode && section !== "模型配置") setSection("模型配置"); }, [developerMode, section]);
  const [st, setSt] = useState<SettingsView | null>(null);
  const [engine, setEngine] = useState<PhoneEngineSettingsView | null>(null);
  const [engineError, setEngineError] = useState("");
  const [running, setRunning] = useState(false);
  const [edit, setEdit] = useState<CapView | null>(null);
  const [testing, setTesting] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [vision, setVision] = useState<{ ok: boolean; text: string } | null>(null);
  const [migration, setMigration] = useState<Awaited<ReturnType<typeof loop.almaHistoryMigrationPlan>>>([]);
  const [migrationBatch, setMigrationBatch] = useState("");
  const [migrationProgress, setMigrationProgress] = useState<Awaited<ReturnType<typeof loop.almaHistoryMigrationProgress>>>([]);
  const [migrationRecovery, setMigrationRecovery] = useState<Awaited<ReturnType<typeof loop.almaHistoryMigrationRecovery>> | null>(null);
  const [migrationBusy, setMigrationBusy] = useState(false);
  const [almaCatalog, setAlmaCatalog] = useState<{ skills: any; hooks: any; hooksPath: any; mcpServers: any } | null>(null);
  const [memoryMigration, setMemoryMigration] = useState("");
  const [attachmentMigration, setAttachmentMigration] = useState("");
  const load = () => loop.usage().then((u) => setRunning(u.agentRunning)).catch((e) => ctx.toast(String(e), true));
  useEffect(() => {
    loop.settings().then(setSt).catch((e) => ctx.toast(String(e), true));
    if (desktop) load();
  }, [desktop]);
  useEffect(() => {
    if (!desktop) return;
    loop.almaRuntimeCatalog().then(setAlmaCatalog).catch(() => setAlmaCatalog(null));
  }, [desktop]);
  useEffect(() => {
    if (!desktop) return;
    loop.almaHistoryMigrationPlan().then((value) => setMigration(value ?? [])).catch(() => setMigration([]));
  }, [desktop]);

  // 其他能力也能修改共用的供应商地址，保存后要重新检查手机授权。
  useEffect(() => {
    if (!desktop || !st) return;
    let current = true;
    setEngine(null);
    setEngineError("");
    loop.phoneEngineSettings().then((v) => { if (current) setEngine(v); })
      .catch((e) => { if (current) setEngineError(String(e)); });
    return () => { current = false; };
  }, [desktop, st?.providers]);

  const testVision = async () => {
    setTesting(true);
    setVision(null);
    try {
      const r = await loop.testVision();
      const took = `${(r.ms / 1000).toFixed(1)}s${r.costCny > 0 ? ` · ¥${r.costCny.toFixed(4)}` : ""}`;
      setVision(
        !r.answered ? { ok: false, text: `模型没有回答：${r.reason}` }
        : r.ok ? { ok: true, text: `看屏幕正常 · ${r.model} · ${took}` }
        : { ok: false, text: `模型回答了，但没找对（${r.reason}）· ${r.model} · ${took}。换一个能看图的模型试试` },
      );
      load();
    } catch (e) {
      setVision({ ok: false, text: `测试失败：${String(e)}` });
    } finally {
      setTesting(false);
    }
  };

  async function resetLocate() {
    setResetting(true);
    try {
      setSt(await loop.resetLocate());
      setVision(null);
      ctx.toast("看屏幕已恢复跟随手机操作模型");
    } catch (e) { ctx.toast(String(e), true); }
    finally { setResetting(false); }
  }

  const fromFile = engine?.enabled && engine.source === "file";
  function modelRow(id: CapView["id"]) {
    const phone = id === "phone";
    if (!desktop && (phone || id === "locate")) return null;
    const entry = st?.caps.find((c) => c.id === id);
    if (!entry || !st) return null;
    const cap = id === "locate" ? entry : { ...entry, label: labels[id] };
    const r = cap.route;
    const p = r && st.providers[r.provider];
    const disabled = (phone && !engine) || resetting || (testing && id === "locate");
    const status = !phone ? (cap.configured ? "已配置" : p?.keySet === false || !p ? "缺 Key" : "未配置")
      : !engine ? (engineError ? "读取失败" : "读取中…") : engine.error ? "待修复"
      : !engine.enabled ? "兼容路径" : fromFile ? "JSON 优先" : "已启用";
    return (
      <div key={id} className="cap" onClick={() => { if (!disabled) setEdit(cap); }}>
        <div><div className="t">{cap.label}</div><div className="d">{cap.hint}</div></div>
        <div className="m">
          {phone && fromFile ? <><div>使用路由 JSON</div><div className="d mono">{engine.routesPath}</div></> : <>
            <div><span>{p?.name || r?.provider || "—"}</span> · <span className="mono">{r?.model || "没选模型"}</span></div>
            {r && <div className="d mono">{r.protocol} · json {r.json} · ¥{r.price.input} / ¥{r.price.output} 每百万</div>}
          </>}
        </div>
        <span className={!phone ? (cap.configured ? "up" : "down") : engineError || engine?.error ? "down" : engine?.enabled ? "up" : "dim"}>{status}</span>
        <button className="btn sm" disabled={disabled} onClick={(e) => { e.stopPropagation(); setEdit(cap); }}>编辑</button>
      </div>
    );
  }

  return (
    <>
      <SectionHead title="自定义模型" sub="哪件事交给哪个模型，改完下一次调用就生效">
        {desktop && <div className="seg">{(developerMode ? ["模型配置", "空闲检查手机流程", "更多选项"] : ["模型配置"]).map(name =>
          <button key={name} className={section === name ? "on" : ""} aria-pressed={section === name} onClick={() => setSection(name)}>{name}</button>
        )}</div>}
      </SectionHead>
      <div className="card set-card" hidden={section !== "模型配置"}>
        <h4 className="h4">用哪个模型</h4>
        <div className="caps">{st ? primary.map(modelRow) : <div className="dim">读取中…</div>}</div>
        {desktop && (engineError || engine?.error) && <p className="down" role="alert">手机操作：{userFacingError(engineError || engine?.error || "")} <DeveloperDetails error={engineError || engine?.error} /></p>}
        {desktop && engine && <p className="model-note" role="status">
          {!engine.enabled ? "当前使用兼容执行器。编辑「手机操作」并确认共享后，后续任务改用新引擎。"
            : fromFile ? "开发者设置中的 JSON 优先于「手机操作」模型，数据共享按文件配置执行。"
            : engine.error ? "请重新编辑「手机操作」并确认共享选项。"
            : `新手机引擎可共享任务和界面文字，${engine.screenshots ? "已允许发送截图" : "不发送截图"}。SMA 文本、视觉和图片模型在下方单独设置。`}
          更改不替换正在执行的任务。
        </p>}
        {desktop && st && <div className="row2" style={{ marginTop: 6, fontSize: 12 }}>
          <span className="dim">后台联网研究</span>
          <span className="seg seg-sm">
            {([[true, "开"], [false, "关"]] as const).map(([on, l]) => (
              <button key={l} className={(st.webResearch ?? true) === on ? "on" : ""} onClick={async () => {
                try { setSt(await loop.setWebResearch(on)); ctx.toast(on ? "已允许已开启联网研究的账号检索公开资料" : "后续后台研究只读本地资料"); } catch (e) { ctx.toast(String(e), true); }
              }}>{l}</button>
            ))}
          </span>
          <span className="dim">在运营复盘设置中为账号开启主动研究与公开检索。研究结果见账号的「增长与试验」。</span>
        </div>}
        <div className="src">保存在 {st?.path ?? "~/.loop/settings.json"}（只有你能读），改完下一次调用就生效 · 在「设置 → 账单与用量」查看花费</div>
      </div>
      {section === "模型配置" && <CodexRuntime />}
      {desktop && developerMode && <div className="card set-card" hidden={section !== "空闲检查手机流程"}><IdleLearningCard toast={ctx.toast} /></div>}
      {desktop && developerMode && st && <details className="card set-card model-more" hidden={section !== "更多选项"}>
        <summary>高级设置</summary>
        <div className="caps">{modelRow("locate")}</div>
        <div className="row2">
          <span className="dim">兼容路径的看屏幕模型：{st.locateOverride ? "已单独设置" : "跟随手机操作"}</span>
          {st.locateOverride && <button className="btn sm" disabled={testing || resetting} onClick={resetLocate}>重置为跟随手机</button>}
          <button className="btn sm gh" disabled={testing || resetting} title="用一张示例屏幕让模型找「我」，看它能不能用" onClick={testVision}>{testing ? "测试中…" : "测试"}</button>
        </div>
        {vision && <div className={`vision-test ${vision.ok ? "up" : "down"}`}>{vision.text}</div>}
      </details>}
      {desktop && developerMode && <details className="card set-card model-more" hidden={section !== "更多选项"}>
        <summary>LOOP harness 历史迁移</summary>
        <div className="row2"><span className="dim">待同步话题</span><b>{(migration ?? []).filter(x => x.needsSync).length}</b><span className="dim">附件待迁移 {(migration ?? []).filter(x => x.attachmentsPending).length}</span><span style={{ flex: 1 }} /><button className="btn sm" disabled={migrationBusy || !(migration ?? []).some(x => x.needsSync)} onClick={async () => {
          setMigrationBusy(true);
          try { const result = await loop.almaImportThreadHistories((migration ?? []).filter(x => x.needsSync).map(x => x.threadId)); const batch = result.find(x => x.batchId)?.batchId ?? ""; setMigrationBatch(batch); if (batch) { setMigrationProgress((await loop.almaHistoryMigrationProgress(batch)) ?? []); setMigrationRecovery(await loop.almaHistoryMigrationRecovery(batch)); } ctx.toast(`已启动迁移批次 ${batch}`); } catch (e) { ctx.toast(String(e), true); } finally { setMigrationBusy(false); }
        }}>{migrationBusy ? "迁移中…" : "导入待同步话题"}</button></div>
        {migrationBatch && <div className="row2"><span className="dim">批次 {migrationBatch}</span><span className="dim">{(migrationProgress ?? []).filter(x => x.status === "imported").length} 已导入 · {(migrationProgress ?? []).filter(x => x.status === "error").length} 失败</span><span className="dim">待重试 {migrationRecovery?.retry.length ?? 0}</span><span style={{ flex: 1 }} /><button className="btn sm gh" onClick={async () => { setMigrationProgress((await loop.almaHistoryMigrationProgress(migrationBatch)) ?? []); setMigrationRecovery(await loop.almaHistoryMigrationRecovery(migrationBatch)); }}>刷新进度</button><button className="btn sm gh" disabled={migrationBusy || !migrationRecovery?.retry.length} onClick={async () => { setMigrationBusy(true); try { await loop.almaHistoryMigrationRetry(migrationBatch); setMigrationProgress((await loop.almaHistoryMigrationProgress(migrationBatch)) ?? []); setMigrationRecovery(await loop.almaHistoryMigrationRecovery(migrationBatch)); } catch (e) { ctx.toast(String(e), true); } finally { setMigrationBusy(false); } }}>重试未完成</button></div>}
        <div className="row2"><span className="dim">LOOP memory</span><span style={{ flex: 1 }} /><button className="btn sm gh" disabled={migrationBusy || !(migration ?? []).some(x => x.needsSync)} onClick={async () => { setMigrationBusy(true); try { const rows = (migration ?? []).filter(x => x.needsSync); let imported = 0; let skipped = 0; for (const row of rows) { const result = await loop.almaImportThreadMemories(row.threadId); imported += result.imported; skipped += result.skipped; } setMemoryMigration(`已导入 ${imported} 条，跳过 ${skipped} 条`); ctx.toast("LOOP memory 已显式同步到 Alma"); } catch (e) { ctx.toast(String(e), true); } finally { setMigrationBusy(false); } }}>同步 LOOP memory 到 Alma</button>{memoryMigration && <span className="dim">{memoryMigration}</span>}</div>
        <div className="row2"><span className="dim">本地附件</span><span style={{ flex: 1 }} /><button className="btn sm gh" disabled={migrationBusy || !(migration ?? []).some(x => x.attachmentsPending)} onClick={async () => { setMigrationBusy(true); try { const rows = (migration ?? []).filter(x => x.attachmentsPending); let imported = 0; let errors = 0; for (const row of rows) { const result = await loop.almaImportThreadAttachments(row.threadId); imported += result.imported; errors += result.errors.length; } setAttachmentMigration(`已上传 ${imported} 个，失败 ${errors} 个`); ctx.toast("本地附件同步完成"); } catch (e) { ctx.toast(String(e), true); } finally { setMigrationBusy(false); } }}>同步本地附件到 Alma</button>{attachmentMigration && <span className="dim">{attachmentMigration}</span>}</div>
        <p className="model-note">LOOP 业务库仍是事实源。附件目前做 digest 审计，memory 同步由用户显式触发，不会由 harness 覆盖 LOOP memory。</p>
      </details>}
      {edit && st && <ModelSheet cap={edit} st={st} engine={engine} onSaved={(v) => { setSt(v); setVision(null); if (desktop) load(); }} onClose={() => setEdit(null)} toast={ctx.toast} />}
      {desktop && developerMode && st && <details className="card set-card model-more" hidden={section !== "更多选项"}>
        <summary>开发者</summary>
        <div className="row2"><span className="dim">Alma runtime catalog</span><button className="btn sm gh" onClick={async () => { try { setAlmaCatalog(await loop.almaRuntimeCatalog()); ctx.toast("已刷新 Alma catalog"); } catch (e) { ctx.toast(String(e), true); } }}>刷新</button><button className="btn sm gh" onClick={async () => { try { const r = await loop.almaImportPlugins(); ctx.toast(`Plugin 导入完成：${r.imported.length} 成功，${r.skipped.length} 跳过`); setAlmaCatalog(await loop.almaRuntimeCatalog()); } catch (e) { ctx.toast(String(e), true); } }}>导入 Plugins</button><button className="btn sm gh" onClick={async () => { try { const r = await loop.almaImportPluginMcps(); ctx.toast(`Plugin MCP 同步完成：${r.imported.length} 成功，${r.skipped.length} 跳过`); setAlmaCatalog(await loop.almaRuntimeCatalog()); } catch (e) { ctx.toast(String(e), true); } }}>同步 Plugin MCP</button>{almaCatalog ? <><span className="pill on">Skills {Array.isArray(almaCatalog.skills?.skills) ? almaCatalog.skills.skills.length : 0}</span><span className="pill on">Hooks {Array.isArray(almaCatalog.hooks?.hooks) ? almaCatalog.hooks.hooks.length : 0}</span><span className="pill on">MCP {Array.isArray(almaCatalog.mcpServers) ? almaCatalog.mcpServers.length : 0}</span></> : <span className="dim">未读取</span>}<span className="dim">由 Alma 管理，Loop 仅展示</span></div>
        {almaCatalog && Array.isArray(almaCatalog.skills?.skills) && almaCatalog.skills.skills.length > 0 && <div className="alma-catalog-list">{almaCatalog.skills.skills.slice(0, 12).map((skill: any) => <div className="row2" key={skill.id || skill.name}><span className="mono">{skill.id || skill.name}</span><span className="dim">{skill.description || skill.path || "Alma skill"}</span><span className="pill on">Alma</span></div>)}</div>}
        {engine && <PhoneEngineCard settings={engine} onChange={setEngine} toast={ctx.toast} />}
        <div className="row2">
          <span className="dim">对话 harness</span>
          <span className="pill on">LOOP · {st.harness === "loop" ? "已连接" : "默认适配层"}</span>
          <span className="dim">LOOP UI、业务库和执行器由 LOOP Host 管理。LOOP harness 负责模型回合、Skill、MCP、handoff 与审批。</span>
          <span style={{ flex: 1 }} />
          <span className="dim">模型进程 {running ? "运行中" : "未启动"}</span>
          <button className="btn sm gh" onClick={async () => {
            try { const ok = await loop.restartAgent(); ctx.toast(ok ? "模型进程已重启" : "模型进程没起来", !ok); load(); }
            catch (e) { ctx.toast(String(e), true); }
          }}>重启</button>
        </div>
        <div className="row2">
          <span className="dim">手机 Agent runtime</span>
          <span className="pill on">{st.phoneAgentRuntime === "alma-mcp" ? "LOOP MCP 规划" : "Legacy engine 执行"}</span>
          <span className="seg seg-sm">{(["legacy-engine", "alma-mcp"] as const).map(runtime => <button key={runtime} disabled={runtime === "alma-mcp" && !st.phoneAgentRuntimeReady} className={st.phoneAgentRuntime === runtime ? "on" : ""} onClick={async () => { try { setSt(await loop.setPhoneAgentRuntime(runtime)); ctx.toast(runtime === "alma-mcp" ? "已启用 LOOP MCP 手机规划" : "已切回 Legacy engine"); } catch (e) { ctx.toast(String(e), true); } }}>{runtime === "alma-mcp" ? "LOOP MCP" : "Legacy engine"}</button>)}</span>
          <span className="dim">LOOP MCP 任务不会启动 legacy executor，SMA 在迁移完成前保持 fail-closed。{st.phoneAgentRuntime === "alma-mcp" && !st.phoneAgentRuntimeReady ? " 当前 bundle 未构建，任务登记会被能力门禁拒绝。" : ""}</span>
        </div>
        <div className="row2"><button className="btn" onClick={() => { localStorage.setItem("loop-dev", "1"); location.reload(); }}>打开群控与调试页</button><span className="dim" style={{ fontSize: 12 }}>旧的网格墙、Observe、批量操作</span></div>
      </details>}
    </>
  );
}
