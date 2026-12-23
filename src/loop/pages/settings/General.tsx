import { useEffect, useState } from "react";
import { CapView, CodexState, loop, PhoneEngineSettingsView, SettingsView } from "../../api";
import { ModelSheet } from "../../ui/ModelSheet";
import { getTransport, tauriTransport } from "../../transport";
import { PhoneEngineCard } from "./PhoneEngineCard";
import { IdleLearningCard } from "./IdleLearningCard";
import { SectionHead } from "../../ui/kit";
import type { Ctx } from "../../LoopApp";

const primary = ["chat", "phone", "computer", "reply", "caption"] as const;
const labels = { chat: "对话与规划", phone: "手机操作", computer: "电脑任务", reply: "写回复", caption: "写文案" };
const codexLabels = { missing: "未安装", downloading: "下载中", extracting: "解压中", verifying: "验证中", ready: "已就绪", error: "出错" };

export function General({ ctx }: { ctx: Ctx }) {
  const desktop = getTransport() === tauriTransport;
  const [section, setSection] = useState("模型配置");
  const [st, setSt] = useState<SettingsView | null>(null);
  const [engine, setEngine] = useState<PhoneEngineSettingsView | null>(null);
  const [engineError, setEngineError] = useState("");
  const [codex, setCodex] = useState<CodexState | null>(null);
  const installing = codex && ["downloading", "extracting", "verifying"].includes(codex.phase);
  const refreshCodex = () => loop.codexStatus().then(setCodex).catch(e => ctx.toast(String(e), true));
  useEffect(() => {
    if (!installing) return;
    const timer = setTimeout(refreshCodex, 800);
    return () => clearTimeout(timer);
  }, [codex]);
  const [running, setRunning] = useState(false);
  const [edit, setEdit] = useState<CapView | null>(null);
  const [testing, setTesting] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [vision, setVision] = useState<{ ok: boolean; text: string } | null>(null);
  const load = () => loop.usage().then((u) => setRunning(u.agentRunning)).catch((e) => ctx.toast(String(e), true));
  useEffect(() => {
    loop.settings().then(setSt).catch((e) => ctx.toast(String(e), true));
    if (desktop) load();
    if (desktop) refreshCodex();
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
        {desktop && <div className="seg">{["模型配置", "空闲学习", "更多选项"].map(name =>
          <button key={name} className={section === name ? "on" : ""} aria-pressed={section === name} onClick={() => setSection(name)}>{name}</button>
        )}</div>}
      </SectionHead>
      <div className="card set-card" hidden={section !== "模型配置"}>
        <h4 className="h4">用哪个模型</h4>
        <div className="caps">{st ? primary.map(modelRow) : <div className="dim">读取中…</div>}</div>
        {desktop && (engineError || engine?.error) && <p className="down" role="alert">手机操作：{engineError || engine?.error}</p>}
        {desktop && engine && <p className="model-note" role="status">
          {!engine.enabled ? "当前使用兼容执行器。编辑「手机操作」并确认共享后，后续任务改用新引擎。"
            : fromFile ? "开发者设置中的 JSON 优先于「手机操作」模型，数据共享按文件配置执行。"
            : engine.error ? "请重新编辑「手机操作」并确认共享选项。"
            : `新手机引擎可共享任务和界面文字，${engine.screenshots ? "已允许发送截图" : "不发送截图"}。`}
          更改不替换正在执行的任务。
        </p>}
        {desktop && st && <div className="row2" style={{ marginTop: 6, fontSize: 12 }}>
          <span className="dim">自学</span>
          <span className="seg seg-sm">
            {([[true, "开"], [false, "关"]] as const).map(([on, l]) => (
              <button key={l} className={(st.webResearch ?? true) === on ? "on" : ""} onClick={async () => {
                try { setSt(await loop.setWebResearch(on)); ctx.toast(on ? "自学已开：手机任务不会做时会上网查教程，办成后记成做法" : "自学已关：手机任务不再上网查教程"); } catch (e) { ctx.toast(String(e), true); }
              }}>{l}</button>
            ))}
          </span>
          <span className="dim">仅兼容执行器使用联网教程。新引擎根据已核验的任务在本机积累操作经验。</span>
        </div>}
        {desktop && st && <div className="row2" style={{ marginTop: 6, fontSize: 12 }}>
          <span>电脑任务运行环境 · Codex</span>
          <span className={codex?.phase === "ready" ? "up" : codex?.phase === "error" ? "down" : "dim"}>
            {codex ? codexLabels[codex.phase] : "读取中…"} {codex?.version}
            {codex?.phase === "downloading" && !!codex.total && Math.floor(100 * (codex.downloaded ?? 0) / codex.total) + "%"}
          </span>
          {codex && !installing && !codex.path && <button className="btn sm" onClick={async () => {
            try { await loop.codexInstall(); await refreshCodex(); } catch (e) { ctx.toast(String(e), true); }
          }}>{codex.phase === "error" ? "重新下载 Codex" : "下载 Codex"}</button>}
          {codex?.path && !installing && <button className="btn sm gh" onClick={async () => {
            try { setCodex(await loop.codexProbe()); } catch (e) { ctx.toast(String(e), true); }
          }}>检测 Codex</button>}
          {codex?.error && <span className="down">{codex.error}</span>}
        </div>}
        <div className="src">保存在 {st?.path ?? "~/.loop/settings.json"}（只有你能读），改完下一次调用就生效 · 在「设置 → 账单与用量」查看花费</div>
      </div>
      {desktop && <div className="card set-card" hidden={section !== "空闲学习"}><IdleLearningCard toast={ctx.toast} /></div>}
      {desktop && st && <details className="card set-card model-more" hidden={section !== "更多选项"}>
        <summary>高级设置</summary>
        <div className="caps">{modelRow("locate")}</div>
        <div className="row2">
          <span className="dim">兼容路径的看屏幕模型：{st.locateOverride ? "已单独设置" : "跟随手机操作"}</span>
          {st.locateOverride && <button className="btn sm" disabled={testing || resetting} onClick={resetLocate}>重置为跟随手机</button>}
          <button className="btn sm gh" disabled={testing || resetting} title="用一张示例屏幕让模型找「我」，看它能不能用" onClick={testVision}>{testing ? "测试中…" : "测试"}</button>
        </div>
        {vision && <div className={`vision-test ${vision.ok ? "up" : "down"}`}>{vision.text}</div>}
      </details>}
      {edit && st && <ModelSheet cap={edit} st={st} engine={engine} onSaved={(v) => { setSt(v); setVision(null); if (desktop) load(); }} onClose={() => setEdit(null)} toast={ctx.toast} />}
      {desktop && st && <details className="card set-card model-more" hidden={section !== "更多选项"}>
        <summary>开发者</summary>
        {engine && <PhoneEngineCard settings={engine} onChange={setEngine} toast={ctx.toast} />}
        <div className="row2">
          <span className="dim">对话引擎</span>
          <span className="seg seg-sm">
            {([["pi", "pi"], ["ai-sdk", "旧版"]] as const).map(([k, l]) => (
              <button key={k} className={(st.harness ?? "pi") === k ? "on" : ""} onClick={async () => {
                try { setSt(await loop.setHarness(k)); ctx.toast(`对话已改用${l}引擎`); } catch (e) { ctx.toast(String(e), true); }
              }}>{l}</button>
            ))}
          </span>
          <span style={{ flex: 1 }} />
          <span className="dim">模型进程 {running ? "运行中" : "未启动"}</span>
          <button className="btn sm gh" onClick={async () => {
            try { const ok = await loop.restartAgent(); ctx.toast(ok ? "模型进程已重启" : "模型进程没起来", !ok); load(); }
            catch (e) { ctx.toast(String(e), true); }
          }}>重启</button>
        </div>
        <div className="row2"><button className="btn" onClick={() => { localStorage.setItem("loop-dev", "1"); location.reload(); }}>打开群控与调试页</button><span className="dim" style={{ fontSize: 12 }}>旧的网格墙、Observe、批量操作</span></div>
      </details>}
    </>
  );
}
