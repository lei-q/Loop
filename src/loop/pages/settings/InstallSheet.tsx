import { useState } from "react";
import { open as pickFile } from "@tauri-apps/plugin-dialog";
import { FoundSkill, InstallPreview, InstallSource, loop } from "../../api";
import { Sheet } from "../../ui/Sheet";
import { Icon } from "../../ui/icons";
import type { Ctx } from "../../LoopApp";

type Way = "path" | "url" | "text";
const WAYS: [Way, string][] = [["path", "本机文件"], ["url", "链接"], ["text", "粘贴内容"]];
const HINT: Record<Way, string> = {
  path: "选一个技能文件夹（里面有 SKILL.md）、一个 .md 文件，或一个 .zip 压缩包。一个包里有多个技能也行。",
  url: "GitHub 仓库地址、.zip 或 .md 的直链都行。仓库会用 git 下载（电脑上要装 git）。",
  text: "把 SKILL.md 的全部内容粘进来，开头要有 --- name / description --- 那一段。",
};

const size = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n > 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

/**
 * 安装技能 in two steps: look inside what was picked (nothing is saved, nothing is run), then
 * install the ones ticked. A scripts warning and "already installed" are shown before the click.
 */
export function InstallSheet({ ctx, title = "安装技能", onDone, onClose }: { ctx: Ctx; title?: string; onDone: (ids: string[]) => void; onClose: () => void }) {
  const [way, setWay] = useState<Way>("path");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [pv, setPv] = useState<InstallPreview | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [overwrite, setOverwrite] = useState(false);

  const cancel = () => { if (pv) loop.skillInstallCancel(pv.token).catch(() => {}); onClose(); };
  const browse = async (dir: boolean) => {
    try {
      const r = await pickFile(dir ? { directory: true } : { filters: [{ name: "技能", extensions: ["md", "zip"] }] });
      if (typeof r === "string") setValue(r);
    } catch (e) { setErr(String(e)); }
  };
  const look = async () => {
    setBusy(true); setErr("");
    try {
      const r = await loop.skillInstallPreview({ kind: way, value } as InstallSource);
      setPv(r);
      // A plugin is installed as one thing; skills found beside it are left out (install them on their own).
      setPicked(r.plugin ? [] : r.skills.map((k) => k.id));
      setOverwrite(false);
    } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  const install = async () => {
    if (!pv) return;
    setBusy(true); setErr("");
    try {
      if (pv.plugin) {
        const p = await loop.pluginInstallCommit(pv.token, overwrite);
        ctx.toast(p.needsApproval ? `「${p.name}」装好了，它的程序要你在「插件」页允许后才运行` : `「${p.name}」装好了`);
        onDone([p.id]);
      } else {
        const ids = await loop.skillInstallCommit(pv.token, picked, overwrite);
        ctx.toast(`已装上 ${ids.length} 个技能`);
        onDone(ids);
      }
    } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  const clash = pv?.plugin ? (pv.pluginExists ? [pv.plugin] : []) : (pv?.skills.filter((k) => picked.includes(k.id) && k.exists) ?? []);
  const toggle = (k: FoundSkill) => setPicked(picked.includes(k.id) ? picked.filter((x) => x !== k.id) : [...picked, k.id]);

  return (
    <Sheet icon="＋" title={title} sub={pv ? "先看看里面有什么，确认再装" : "从文件、链接或粘贴的内容安装（技能或插件，会自动认出来）"} width={640} onClose={cancel}
      foot={<>
        <span className="sp" />
        {pv && <button className="btn gh" disabled={busy} onClick={() => { loop.skillInstallCancel(pv.token).catch(() => {}); setPv(null); setErr(""); }}>重新选</button>}
        <button className="btn gh" onClick={cancel}>取消</button>
        {pv
          ? <button className="btn pri" disabled={busy || (!pv.plugin && !picked.length) || (clash.length > 0 && !overwrite)} onClick={install}>{busy ? "安装中…" : pv.plugin ? "安装这个插件" : `安装 ${picked.length} 个`}</button>
          : <button className="btn pri" disabled={busy || !value.trim()} onClick={look}>{busy ? "检查中…" : "检查一下"}</button>}
      </>}>
      {!pv ? (
        <div className="inst">
          <span className="seg">{WAYS.map(([k, l]) => <button key={k} className={way === k ? "on" : ""} onClick={() => { setWay(k); setValue(""); setErr(""); }}>{l}</button>)}</span>
          <div className="dim inst-h">{HINT[way]}</div>
          {way === "text"
            ? <textarea className="inst-ta" value={value} onChange={(e) => setValue(e.target.value)} placeholder={"---\nname: 周计划\ndescription: 用户要排下周发什么时用\n---\n这一轮要……"} />
            : <input className="inst-in" value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === "Enter" && value.trim() && look()}
                placeholder={way === "path" ? "/Users/你/Downloads/my-skill" : "https://github.com/…"} autoFocus />}
          {way === "path" && <div className="row2" style={{ gap: 8 }}>
            <button className="btn sm" onClick={() => browse(true)}>选文件夹…</button>
            <button className="btn sm" onClick={() => browse(false)}>选 .md / .zip…</button>
          </div>}
          {err && <div className="down inst-err">{err}</div>}
          <div className="src">安装前不会运行里面的任何东西；单次最多 50 MB、2000 个文件，压缩包里的链接和越界路径会被拒绝。</div>
        </div>
      ) : (
        <div className="inst">
          {pv.plugin && (
            <div className="inst-it on plg-pv">
              <span className="inst-ic"><Icon name="plugin" size={17}/></span>
              <span className="inst-tx">
                <span className="inst-n">{pv.plugin.name}{pv.plugin.version && <span className="dim"> {pv.plugin.version}</span>}{pv.pluginExists && <span className="ktag amber">已有同名</span>}<span className="ktag">插件</span></span>
                <span className="dim inst-d">{pv.plugin.description || "（没有说明）"}</span>
                {pv.plugin.skills.length > 0 && <span className="dim inst-m">技能：{pv.plugin.skills.map((k) => k.name).join("、")}</span>}
                {pv.plugin.mcp.map((m) => <span key={m.name} className="mono inst-m plg-cmd">MCP · {m.commandLine}</span>)}
                {pv.plugin.hooks.map((h) => <span key={h.id} className="mono inst-m plg-cmd">hook · {h.event}{h.matcher ? `（${h.matcher}）` : ""}：{h.command}</span>)}
              </span>
            </div>
          )}
          {pv.plugin && pv.skills.length > 0 && <div className="dim inst-m">里面另有 {pv.skills.length} 个不在插件里的技能，这次没有一起装；要的话单独装一次。</div>}
          <div className="inst-list">
            {!pv.plugin && pv.skills.map((k) => (
              <label key={k.id} className={`inst-it ${picked.includes(k.id) ? "on" : ""}`}>
                <input type="checkbox" checked={picked.includes(k.id)} onChange={() => toggle(k)} />
                <span className="inst-ic"><Icon name="skills" size={17}/></span>
                <span className="inst-tx">
                  <span className="inst-n">{k.name}{k.exists && <span className="ktag amber">已有同名</span>}{k.tools.length > 0 && <span className="ktag">会上网</span>}</span>
                  <span className="dim inst-d">{k.description || "（没有描述）"}</span>
                  <span className="dim inst-m">{k.files} 个文件 · {size(k.bytes)}</span>
                </span>
              </label>
            ))}
          </div>
          {pv.warnings.map((w, i) => <div key={i} className="inst-warn"><Icon name="warning" size={14}/> {w}</div>)}
          {clash.length > 0 && <label className="inst-ow"><input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} /> 覆盖已有的「{clash.map((k) => k.name).join("、")}」（旧的会被替换{pv?.plugin ? "，它带的程序要重新允许才运行" : ""}）</label>}
          {err && <div className="down inst-err">{err}</div>}
        </div>
      )}
    </Sheet>
  );
}
