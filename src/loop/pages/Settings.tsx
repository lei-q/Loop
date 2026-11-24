import { useEffect, useState } from "react";
import { AiSkill, ago, CapView, loop, SettingsView } from "../api";
import { UpdateProgress, useUpdate } from "../ui/Update";
import { AdbCard } from "../ui/Adb";
import { ModelSheet } from "../ui/ModelSheet";
import type { Ctx } from "../LoopApp";

/**
 * 设置: which model does what (Provider / Protocol / API Key / Model / Price / Json per
 * capability), cloud-phone AK/SK, adb, updates. All saved in ~/.loop/settings.json; the model
 * process picks changes up on its next call.
 */
export function Settings({ ctx }: { ctx: Ctx }) {
  const [u, setU] = useState<any>(null);
  const load = () => loop.usage().then(setU).catch((e) => ctx.toast(String(e), true));
  useEffect(() => { load(); }, []);
  const [st, setSt] = useState<SettingsView | null>(null);
  useEffect(() => { loop.settings().then(setSt).catch((e) => ctx.toast(String(e), true)); }, []);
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
  const [upd, setUpd] = useUpdate();
  const [cloud, setCloud] = useState<{ configured: boolean; accessKey: string } | null>(null);
  const [ak, setAk] = useState("");
  const [sk, setSk] = useState("");
  useEffect(() => { loop.cloudStatus().then(setCloud).catch(() => {}); }, []);
  const PH: Record<string, string> = { idle: "", checking: "检查中…", latest: "已是最新版本", available: "有新版本", downloading: "下载中", ready: "已下载，空闲时安装", installing: "安装中", error: "检查失败" };
  return (
    <div className="page" style={{ maxWidth: 900 }}>
      <h1 className="h1" style={{ fontSize: 22, marginBottom: 18 }}>设置</h1>
      <div className="card" style={{ padding: "14px 16px" }}>
        <h4 className="h4">用哪个模型</h4>
        <div className="caps">
          {st?.caps.map((c) => {
            const r = c.route;
            const p = r ? st.providers[r.provider] : undefined;
            return (
              <div key={c.id} className="cap" onClick={() => setEdit(c)}>
                <div><div className="t">{c.label}</div><div className="d">{c.hint}</div></div>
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
        <div className="src">保存在 {st?.path ?? "~/.loop/settings.json"}（只有你能读），改完下一次调用就生效 · 花了多少钱在左下角「账单」里看</div>
      </div>
      {edit && st && <ModelSheet cap={edit} st={st} onSaved={(v) => { setSt(v); load(); }} onClose={() => setEdit(null)} toast={ctx.toast} />}
      <SkillsCard toast={ctx.toast} />
      <AdbCard onOpen={() => ctx.adb()} />
      <div className="card" style={{ padding: "14px 16px", marginTop: 14 }}>
        <h4 className="h4">云机（vmaos）<span className="dim" style={{ fontSize: 12, fontWeight: 400, marginLeft: 8 }}>选填 · 只有用云手机才需要</span></h4>
        <div className="dim" style={{ fontSize: 12.5, lineHeight: 1.7, marginBottom: 10 }}>用自己的手机（USB / 无线）可以跳过这一项。云机是放在云端的远程手机：这里填一次账号的 AK / SK，之后在「手机 → 添加一部手机 → 云机」里只填云机编号，Loop 就用这组密钥替你连上它。</div>
        <div className="row2" style={{ marginBottom: 10 }}>
          <span className={cloud?.configured ? "up" : "dim"}>{cloud?.configured ? `已配置 · AK ${cloud.accessKey}` : "还没配置"}</span>
        </div>
        <div className="form" style={{ gridTemplateColumns: "1fr 1fr auto", alignItems: "end", display: "grid", gap: 10 }}>
          <label>Access Key（AK）<input value={ak} onChange={(e) => setAk(e.target.value)} placeholder={cloud?.configured ? "不改就留空" : "AK"} /></label>
          <label>Secret Key（SK）<input type="password" value={sk} onChange={(e) => setSk(e.target.value)} placeholder="43 位" /></label>
          <button className="btn" disabled={!ak.trim() || !sk.trim()} onClick={async () => {
            try { await loop.setCloudKeys(ak, sk); setAk(""); setSk(""); setCloud(await loop.cloudStatus()); ctx.toast("已保存 · 只存在这台电脑上"); }
            catch (e) { ctx.toast(String(e), true); }
          }}>保存</button>
        </div>
        <div className="src">AK / SK 只保存在这台电脑的 {st?.path ?? "~/.loop/settings.json"} 里，由 Loop 后台签名取连接票据；界面里拿到的只有一次性票据。保存后到「手机 → 添加一部手机 → 云机」添加。</div>
      </div>
      <div className="card" style={{ padding: "14px 16px", marginTop: 14 }}>
        <h4 className="h4">更新</h4>
        <div className="row2">
          <span>当前版本 <span className="mono">{upd?.current ?? "—"}</span></span>
          <span className="dim" style={{ fontSize: 12 }}>
            {upd ? PH[upd.phase] : ""}{upd?.phase === "available" || upd?.phase === "ready" ? ` ${upd.version}` : ""}
            {upd?.checkedAt ? ` · ${ago(upd.checkedAt)}检查` : ""}
            {upd?.phase === "error" && upd.error ? ` · ${upd.error}` : ""}
          </span>
          <span style={{ flex: 1 }} />
          <button className="btn" disabled={upd?.phase === "checking" || upd?.phase === "downloading" || upd?.phase === "installing"} onClick={async () => {
            try { const s = await loop.updateCheck(); setUpd(s); if (s.phase === "latest") ctx.toast("已是最新版本"); }
            catch (e) { ctx.toast(String(e), true); }
          }}>检查更新</button>
        </div>
        {upd?.phase === "downloading" && <UpdateProgress s={upd} />}
        <div className="src">每天自动检查两次。确认后在后台下载，等手机都空闲时安装并重启。</div>
      </div>
      <div className="card" style={{ padding: "14px 16px", marginTop: 14 }}>
        <h4 className="h4">开发者</h4>
        <div className="row2"><button className="btn" onClick={() => { localStorage.setItem("loop-dev", "1"); location.reload(); }}>打开群控与调试页</button><span className="dim" style={{ fontSize: 12 }}>旧的网格墙、Observe、批量操作</span></div>
      </div>
    </div>
  );
}

/** 对话技能: the bundled ones and the user's own (~/.loop/skills), and the folder to add them. */
function SkillsCard({ toast }: { toast: (t: string, bad?: boolean) => void }) {
  const [list, setList] = useState<AiSkill[]>([]);
  const load = () => loop.chatSkills().then(setList).catch(() => setList([]));
  useEffect(() => { load(); }, []);
  const mine = list.filter((k) => k.source === "user");
  return (
    <div className="card" style={{ padding: "14px 16px", marginTop: 14 }}>
      <h4 className="h4">对话技能</h4>
      <div className="caps">
        {list.map((k) => (
          <div key={k.id} className="cap" title={k.path}>
            <div><div className="t">{k.icon} {k.name}</div><div className="d">{k.description || "（没有描述：Loop 不知道什么时候该用它）"}</div></div>
            <div className="m"><div className="d">{k.source === "user" ? "你加的" : "内置"}{k.tools.length ? ` · 会用 ${k.tools.join("、")}` : ""}</div></div>
          </div>
        ))}
      </div>
      <div className="row2" style={{ marginTop: 10, fontSize: 12 }}>
        <button className="btn sm" onClick={async () => { try { await loop.openSkillsDir(); } catch (e) { toast(String(e), true); } }}>打开技能文件夹</button>
        <button className="btn sm gh" onClick={() => { load(); toast("刷新好了"); }}>刷新</button>
        <span style={{ flex: 1 }} />
        <span className="dim">{mine.length ? `你加了 ${mine.length} 个` : "还没加过自己的"}</span>
      </div>
      <div className="src">在对话里输入「/」手动选；不选时，Loop 看到合适的事会按描述自己拿来用。技能放在 ~/.loop/skills，一个 .md 文件或一个带 SKILL.md 的文件夹（和 Claude 的 Agent Skills 格式一样），存好就生效。</div>
    </div>
  );
}

