import { useEffect, useMemo, useState } from "react";
import { AiSkill, loop } from "../../api";
import { CardGrid, Drawer, SectionHead, Tag, Toggle } from "../../ui/kit";
import { ImportSheet } from "./ImportSheet";
import { InstallSheet } from "./InstallSheet";
import type { Ctx } from "../../LoopApp";
import { Icon } from "../../ui/icons";

type Filter = "all" | "on" | "mine";
const FILTERS: [Filter, string][] = [["all", "全部"], ["on", "已开启"], ["mine", "我加的"]];
const WEB = ["web_search", "fetch_page"];

/**
 * 对话技能: every skill as a card (switch, where it is from, what it needs), a detail panel, and
 * installing. Off means the model never sees it and「/」does not list it. Skills are plain files in
 * ~/.loop/skills, so the folder stays the source of truth.
 */
export function Skills({ ctx }: { ctx: Ctx }) {
  const [list, setList] = useState<AiSkill[] | null>(null);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [detail, setDetail] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [importing, setImporting] = useState(false);
  const [menu, setMenu] = useState(false);
  const load = () => loop.skillsAll().then(setList).catch((e) => { setList([]); ctx.toast(String(e), true); });
  useEffect(() => { load(); }, []);

  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (list ?? []).filter((k) =>
      (filter === "all" || (filter === "on" ? k.enabled : k.source === "user")) &&
      (!t || `${k.name} ${k.description} ${k.id}`.toLowerCase().includes(t)));
  }, [list, q, filter]);
  const on = (list ?? []).filter((k) => k.enabled).length;
  const cur = list?.find((k) => k.id === detail) ?? null;

  const setEnabled = async (k: AiSkill, v: boolean) => {
    setList((l) => l && l.map((x) => (x.id === k.id ? { ...x, enabled: v } : x)));
    try { await loop.skillSetEnabled(k.id, v); } catch (e) { ctx.toast(String(e), true); load(); }
  };
  const remove = async (k: AiSkill) => {
    try { await loop.skillDelete(k.id); setDetail(null); ctx.toast(`已删除「${k.name}」`); load(); } catch (e) { ctx.toast(String(e), true); }
  };

  return (
    <>
      <SectionHead title="技能" sub={list ? `共 ${list.length} 个，${on} 个开着。对话里输入「/」手动选；不选时，Loop 看到合适的事会按描述自己拿来用。` : "读取中…"}>
        <input className="set-q" value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索技能" aria-label="搜索技能" />
        <div className="dd set-dd" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setMenu(false); }}>
          <button className="btn pri" onClick={() => setMenu(!menu)} aria-haspopup="menu" aria-expanded={menu}><Icon name="plus" size={15}/> 安装 <Icon name={menu ? "chevronUp" : "chevronDown"} size={14}/></button>
          {menu && (
            <div className="dd-pop set-menu" role="menu">
              <button role="menuitem" className="dd-it" onClick={() => { setMenu(false); setInstalling(true); }}><div className="dd-l">从文件、链接或粘贴安装</div><div className="dd-n">文件夹、.md、.zip、GitHub 地址</div></button>
              <button role="menuitem" className="dd-it" onClick={() => { setMenu(false); setImporting(true); }}><div className="dd-l">从 Claude Code 导入</div><div className="dd-n">把 ~/.claude/skills 里的挑过来</div></button>
              <button role="menuitem" className="dd-it" onClick={async () => { setMenu(false); try { await loop.openSkillsDir(); } catch (e) { ctx.toast(String(e), true); } }}><div className="dd-l">打开技能文件夹</div><div className="dd-n">自己把文件放进去，存好就生效</div></button>
            </div>
          )}
        </div>
        <button className="btn gh" onClick={() => { load(); ctx.toast("刷新好了"); }}>刷新</button>
      </SectionHead>
      <div className="set-filters">
        {FILTERS.map(([k, l]) => <button key={k} className={`chip ${filter === k ? "on" : ""}`} onClick={() => setFilter(k)}>{l}{k === "mine" && list ? ` ${list.filter((x) => x.source === "user").length}` : ""}</button>)}
      </div>
      {list && (
        <CardGrid>
          {shown.map((k) => (
            <div key={k.id} className={`sk ${k.enabled ? "" : "off"}`} onClick={() => setDetail(k.id)} role="button" tabIndex={0}
              onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setDetail(k.id))}>
              <div className="sk-h">
                <span className="sk-ic"><Icon name="skills" size={17}/></span>
                <span className="sk-n">{k.name}</span>
                <Toggle on={k.enabled} onChange={(v) => setEnabled(k, v)} label={k.enabled ? `关掉「${k.name}」` : `打开「${k.name}」`} />
              </div>
              <div className="sk-d">{k.description || "（没有描述：Loop 不知道什么时候该用它）"}</div>
              <div className="sk-f">
                <Tag tone={k.source === "user" ? "orange" : undefined}>{k.origin ? `插件 · ${k.origin}` : k.source === "user" ? "你加的" : "内置"}</Tag>
                {k.tools.some((t) => WEB.includes(t)) && <Tag title={`会用 ${k.tools.join("、")}`}>会上网</Tag>}
                {!k.enabled && <Tag tone="amber">已关闭</Tag>}
              </div>
            </div>
          ))}
          {filter !== "on" && !q.trim() && (
            <button className="sk add" onClick={() => setInstalling(true)}>
              <Icon name="plus" size={14} />
              <span>安装一个技能</span>
              <span className="dim">文件、链接、粘贴都行</span>
            </button>
          )}
        </CardGrid>
      )}
      {list && !shown.length && <div className="dim set-empty">{q.trim() ? `没有找到「${q.trim()}」` : filter === "mine" ? "还没加过自己的技能，点右上角「安装」。" : "没有技能"}</div>}
      <div className="src">技能放在 ~/.loop/skills：一个 .md 文件，或一个带 SKILL.md 的文件夹（和 Claude 的 Agent Skills 格式一样），存好就生效。</div>
      {cur && (
        <Drawer icon={cur.icon} title={cur.name} sub={cur.origin ? `来自插件「${cur.origin}」` : cur.source === "user" ? "你加的" : "内置"} onClose={() => setDetail(null)}
          foot={<>
            <Toggle on={cur.enabled} onChange={(v) => setEnabled(cur, v)} label={cur.enabled ? "关掉" : "打开"} />
            <span className="dim" style={{ fontSize: 12.5 }}>{cur.enabled ? "已开启" : "已关闭"}</span>
            <span className="sp" />
            {cur.source === "user" && <button className="btn danger" onClick={() => remove(cur)}>删除</button>}
          </>}>
          <div className="kdr-sec"><h4 className="h4">什么时候用</h4><div className="kdr-p">{cur.description || "（没有描述：Loop 不知道什么时候该用它）"}</div></div>
          {cur.tools.length > 0 && <div className="kdr-sec"><h4 className="h4">会用的工具</h4><div className="sk-f">{cur.tools.map((t) => <Tag key={t}>{t}</Tag>)}</div></div>}
          <div className="kdr-sec"><h4 className="h4">位置</h4><div className="mono kdr-path">{cur.path}</div></div>
          <div className="kdr-sec"><h4 className="h4">用它时 Loop 会照着做</h4><pre className="kdr-pre">{cur.instructions || "（空）"}</pre></div>
        </Drawer>
      )}
      {importing && <ImportSheet ctx={ctx} kinds={["skill"]} onClose={() => setImporting(false)} onDone={() => { setImporting(false); load(); }} />}
      {installing && <InstallSheet ctx={ctx} onClose={() => setInstalling(false)} onDone={() => { setInstalling(false); load(); }} />}
    </>
  );
}
