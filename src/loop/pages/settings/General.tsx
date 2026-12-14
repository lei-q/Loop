import { useEffect, useState } from "react";
import { CapView, loop, SettingsView } from "../../api";
import { ModelSheet } from "../../ui/ModelSheet";
import { getTransport, tauriTransport } from "../../transport";
import { PhoneEngineCard } from "./PhoneEngineCard";
import { SectionHead } from "../../ui/kit";
import type { Ctx } from "../../LoopApp";

/** 模型: which model does what, the chat engine, and the model process. Saved in ~/.loop/settings.json. */
export function General({ ctx }: { ctx: Ctx }) {
  const [u, setU] = useState<any>(null);
  const load = () => loop.usage().then(setU).catch((e) => ctx.toast(String(e), true));
  useEffect(() => { load(); }, []);
  const [st, setSt] = useState<SettingsView | null>(null);
  useEffect(() => { loop.settings().then(setSt).catch((e) => ctx.toast(String(e), true)); }, []);
  const desktop = getTransport() === tauriTransport;
  const [edit, setEdit] = useState<CapView | null>(null);
  const [testing, setTesting] = useState(false);
  const [vision, setVision] = useState<{ ok: boolean; text: string } | null>(null);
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
  return (
    <>
      <SectionHead title="模型" sub="哪件事交给哪个模型，改完下一次调用就生效" />
      <div className="card set-card">
        <h4 className="h4">用哪个模型</h4>
        <div className="caps">
          {st?.caps.map((c) => {
            const r = c.route;
            const p = r ? st.providers[r.provider] : undefined;
            return (
              <div key={c.id} className="cap" onClick={() => setEdit(c)}>
                <div><div className="t">{c.label}</div><div className="d">{desktop && c.id === "explore" ? "原手机引擎用它办事、探索新流程。实验引擎的模型在下方单独设置。" : c.hint}</div></div>
                <div className="m">
                  <div><span>{p?.name || r?.provider || "—"}</span> · <span className="mono">{r?.model || "没选模型"}</span></div>
                  <div className="d mono">{r ? `${r.protocol} · json ${r.json} · ¥${r.price.input} / ¥${r.price.output} 每百万` : ""}</div>
                </div>
                <span className={c.configured ? "up" : "down"}>{c.configured ? "已配置" : p?.keySet === false || !p ? "缺 Key" : "未配置"}</span>
                <div className="row2" style={{ gap: 6, justifyContent: "flex-end" }}>
                  {c.id === "locate" && (
                    <button className="btn sm gh" disabled={testing} title="用一张示例屏幕让模型找「我」，看它能不能用"
                      onClick={(e) => { e.stopPropagation(); testVision(); }}>{testing ? "测试中…" : "测试"}</button>
                  )}
                  <button className="btn sm" onClick={(e) => { e.stopPropagation(); setEdit(c); }}>编辑</button>
                </div>
              </div>
            );
          })}
          {!st && <div className="dim">读取中…</div>}
        </div>
        {vision && <div className={`vision-test ${vision.ok ? "up" : "down"}`}>{vision.text}</div>}
        <div className="row2" style={{ marginTop: 10, fontSize: 12 }}>
          <span className="dim">对话引擎</span>
          <span className="seg seg-sm">
            {([["pi", "pi（推荐）"], ["ai-sdk", "旧版"]] as const).map(([k, l]) => (
              <button key={k} className={(st?.harness ?? "pi") === k ? "on" : ""} onClick={async () => {
                try { setSt(await loop.setHarness(k)); ctx.toast(k === "pi" ? "对话改用 pi：边写边显示，技能会自己拿来用" : "对话改回旧版引擎"); } catch (e) { ctx.toast(String(e), true); }
              }}>{l}</button>
            ))}
          </span>
          <span style={{ flex: 1 }} />
          <span className="dim">模型进程 {u?.agentRunning ? "运行中" : "未启动"}</span>
          <button className="btn sm gh" onClick={async () => { const ok = await loop.restartAgent(); ctx.toast(ok ? "模型进程已重启" : "模型进程没起来", !ok); load(); }}>重启</button>
        </div>
        <div className="row2" style={{ marginTop: 6, fontSize: 12 }}>
          <span className="dim">自学</span>
          <span className="seg seg-sm">
            {([[true, "开"], [false, "关"]] as const).map(([on, l]) => (
              <button key={l} className={(st?.webResearch ?? true) === on ? "on" : ""} onClick={async () => {
                try { setSt(await loop.setWebResearch(on)); ctx.toast(on ? "自学已开：手机任务不会做时会上网查教程，办成后记成做法" : "自学已关：手机任务不再上网查教程"); } catch (e) { ctx.toast(String(e), true); }
              }}>{l}</button>
            ))}
          </span>
          <span className="dim">手机任务不会做、或总出错时，上网搜教程，办成后把走通的路记成做法；搜索词只写 App 名和要办的事</span>
        </div>
        <div className="src">保存在 {st?.path ?? "~/.loop/settings.json"}（只有你能读），改完下一次调用就生效 · 花了多少钱在左下角「账单」里看</div>
      </div>
      {desktop && st && <PhoneEngineCard st={st} toast={ctx.toast} />}
      {edit && st && <ModelSheet cap={edit} st={st} onSaved={(v) => { setSt(v); load(); }} onClose={() => setEdit(null)} toast={ctx.toast} />}
      <div className="card set-card">
        <h4 className="h4">开发者</h4>
        <div className="row2"><button className="btn" onClick={() => { localStorage.setItem("loop-dev", "1"); location.reload(); }}>打开群控与调试页</button><span className="dim" style={{ fontSize: 12 }}>旧的网格墙、Observe、批量操作</span></div>
      </div>
    </>
  );
}
