import { useEffect, useState } from "react";
import { AccountView, fans, loop, schedText, signed, SkillCard, SpaceDef, STATUS, TRUST } from "../api";
import type { Ctx } from "../LoopApp";
import { Sheet } from "../ui/Sheet";

const ICON: Record<string, string> = { publish: "↑", reply_comments: "💬", read_stats: "📊", warmup: "🌱", morning_check: "☀" };

/** 空间 · 社媒运营 (prototype `#v-ops`): the accounts at a glance and the skills this space offers. */
export function Space({ ctx, space, tab, tick, newTask }: { ctx: Ctx; space: SpaceDef; tab?: string; tick: number; newTask: (skill?: string, kind?: "rep" | "pub") => void }) {
  const [t, setT] = useState(tab ?? "acct");
  const [accounts, setAccounts] = useState<AccountView[]>([]);
  const [skills, setSkills] = useState<SkillCard[]>([]);
  useEffect(() => { if (tab) setT(tab); }, [tab]);
  useEffect(() => {
    loop.accounts().then(setAccounts).catch(() => {});
    loop.skills(space.id).then(setSkills).catch((e) => ctx.toast(String(e), true));
  }, [space.id, tick]);
  const personas = new Set(accounts.map((a) => a.personaName)).size;
  const delta = accounts.reduce((s, a) => s + (a.delta ?? 0), 0);
  const followers = accounts.reduce((s, a) => s + (a.followers ?? 0), 0);
  const runs = skills.reduce((s, k) => s + k.runs30d, 0);
  const ok = skills.reduce((s, k) => s + k.ok30d, 0);
  return (
    <div className="ov2">
      <div className="ph2">
        <div>
          <div className="sph"><span className="pk2">◆ 空间</span>{personas} 个人设 · {accounts.length} 个账号</div>
          <h1 className="t">{space.name}</h1>
        </div>
        <div className="r">
          <div className="seg">
            <button className={t === "acct" ? "on" : ""} onClick={() => setT("acct")}>账号一览</button>
            <button className={t === "tpl" ? "on" : ""} onClick={() => setT("tpl")}>可用技能</button>
          </div>
          <button className="btn pri" onClick={() => newTask(undefined, "pub")}>↑ 发布内容</button>
        </div>
      </div>
      <div className="roi">
        <div><div className="k">粉丝</div><div className="n">{fans(followers)}</div><div className="s">{accounts.length} 个账号合计 · 昨天 {signed(delta)}</div></div>
        <div><div className="k">在跑的技能</div><div className="n">{skills.filter((s) => s.accounts.length).length} / {skills.length}</div><div className="s">交给 Loop 的日常</div></div>
        <div><div className="k">近 30 天运行</div><div className="n">{runs}</div><div className="s">次</div></div>
        <div><div className="k">成功率</div><div className="n" style={{ color: runs ? "var(--mint)" : undefined }}>{runs ? `${Math.round((ok / runs) * 100)}%` : "—"}</div><div className="s">近 30 天</div></div>
      </div>
      <div className="obody">
        {t === "acct" && (
          <div className="card" style={{ padding: 0, overflow: "hidden" }}>
            <div className="arow h"><span>账号</span><span>手机</span><span>粉丝</span><span>昨天</span><span>回评论</span><span>状态</span></div>
            {accounts.map((a) => {
              const p = ctx.phones.find((x) => x.id === a.phoneId);
              return (
                <div key={a.id} className="arow" onClick={() => ctx.go({ page: "acct", id: a.id })}>
                  <span style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                    <span className="ava" style={{ width: 26, height: 26, fontSize: 11 }}>{a.personaName.slice(0, 1) || "号"}</span>
                    <span style={{ minWidth: 0 }}><b style={{ fontWeight: 500 }}>{a.handle}</b><small className="dim" style={{ display: "block", fontSize: 11 }}>人设 · {a.personaName}</small></span>
                  </span>
                  <span>{p && <><span className={`rg ${p.region}`}>{p.region === "cn" ? "国内" : "海外"}</span> {p.name}</>}</span>
                  <span className="mono">{fans(a.followers)}</span>
                  <span className="mono" style={{ color: (a.delta ?? 0) < 0 ? "var(--red)" : "var(--mint)", fontSize: 12 }}>{signed(a.delta)}</span>
                  <span className="dim">{a.replyTrust ? TRUST[a.replyTrust] : "未开启"}</span>
                  <span><span className={`st ${a.status}`}>{a.statusNote || STATUS[a.status]}</span></span>
                </div>
              );
            })}
            {accounts.length === 0 && <div className="dim" style={{ padding: 18 }}>还没有账号 · 到「账号」里添加</div>}
          </div>
        )}
        {t === "tpl" && (
          <div className="tpl">
            {skills.map((s) => {
              const k = s.id.split(".").pop() ?? "";
              const rate = s.runs30d ? Math.round((s.ok30d / s.runs30d) * 100) : null;
              return (
                <div key={s.id} className="tpc">
                  <div className="h"><span className="ic3">{ICON[k] ?? "✦"}</span><b>{s.title}</b><span className="dim mono" style={{ marginLeft: "auto", fontSize: 11 }}>v{s.version}</span></div>
                  <p>{s.about}</p>
                  <div className="rr">{rate != null ? `近 30 天 ${s.runs30d} 次 · 成功率 ${rate}%` : "还没跑过"}</div>
                  <div className="dim" style={{ fontSize: 11.5 }}>
                    {schedText(s.schedule)}{s.commits.length ? ` · 提交前要放行（${s.commits.map((c) => ({ reply: "发送", publish: "发笔记", like: "点赞", follow: "关注" } as Record<string, string>)[c] ?? c).join("、")}）` : ""}
                  </div>
                  <div className="f">
                    <span className={`st ${s.accounts.length ? "ok" : "fx"}`}>{s.accounts.length ? `${s.accounts.length} 个号在用` : "已有技能"}</span>
                    <button className="btn sm" onClick={() => newTask(s.id, k === "publish" ? "pub" : "rep")}>交给 Loop</button>
                  </div>
                </div>
              );
            })}
            {skills.length === 0 && <div className="dim">这个空间还没有技能</div>}
          </div>
        )}
      </div>
    </div>
  );
}

/** 空间商店 (prototype `#spSheet`). A space is only a view: removing it loses nothing. */
export function SpaceStore({ ctx, installed, catalog, onChange, onClose }: {
  ctx: Ctx; installed: string[]; catalog: SpaceDef[]; onChange: (l: string[]) => void; onClose: () => void;
}) {
  const set = async (s: SpaceDef, on: boolean) => {
    try {
      onChange(await loop.setSpace(s.id, on));
      ctx.toast(on ? `已安装「${s.name}」空间 · 已出现在左侧` : `已移除「${s.name}」· 数据都还在`);
    } catch (e) {
      ctx.toast(String(e), true);
    }
  };
  return (
    <Sheet icon="◆" title="空间" sub="为一个垂直场景打包好的技能和工作台。不装它 Loop 照样能做；装了它，这类事有专属的工作台。" width={860} onClose={onClose}>
      <div className="spc">
        {catalog.map((s) => {
          const on = installed.includes(s.id);
          return (
            <div key={s.id} className={`spo ${on ? "inst" : ""}`}>
              <div className="h">
                <span className="sq" style={{ background: `color-mix(in srgb, ${s.color} 18%, transparent)`, color: s.color }}>{s.short.slice(0, 1)}</span>
                <div><b>{s.name}</b><small>{s.desc}</small></div>
              </div>
              <ul>{s.features.map((f) => <li key={f}>{f}</li>)}</ul>
              {on
                ? <button className="btn sm" onClick={() => set(s, false)}>已安装 · 移除</button>
                : <button className={`btn sm ${s.available ? "pri" : ""}`} disabled={!s.available} onClick={() => set(s, true)}>{s.available ? "安装空间" : "即将推出"}</button>}
            </div>
          );
        })}
      </div>
      <div className="dim" style={{ fontSize: 12, lineHeight: 1.6 }}>空间只是一层视图：它用的技能、账号和记忆是同一套。移除空间不会丢任何数据。</div>
    </Sheet>
  );
}
