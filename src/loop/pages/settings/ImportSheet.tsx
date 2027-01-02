import { useEffect, useState } from "react";
import { ClaudeScan, ImportKind, loop, ScanItem } from "../../api";
import { Sheet } from "../../ui/Sheet";
import type { Ctx } from "../../LoopApp";
import { UserError } from "../../ui/developerMode";

const GROUPS: { kind: ImportKind; key: keyof Pick<ClaudeScan, "skills" | "mcp" | "hooks" | "plugins">; title: string; runs: boolean }[] = [
  { kind: "skill", key: "skills", title: "技能", runs: false },
  { kind: "plugin", key: "plugins", title: "插件", runs: false },
  { kind: "mcp", key: "mcp", title: "MCP", runs: true },
  { kind: "hook", key: "hooks", title: "Hook", runs: true },
];
const sig = (k: ImportKind, id: string) => `${k}:${id}`;

/**
 * 从 Claude Code 导入: what Claude Code has on this computer (skills, plugins, MCP servers, hooks)
 * is listed for the user to pick from. Claude Code's own files are only read, never changed.
 * MCP servers and hooks run programs: their commands are shown in full and the box has to be
 * ticked. A plugin's programs still wait for the yes on the plugin itself.
 */
export function ImportSheet({ ctx, kinds, onDone, onClose }: { ctx: Ctx; kinds?: ImportKind[]; onDone: () => void; onClose: () => void }) {
  const [scan, setScan] = useState<ClaudeScan | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string[]>([]);
  useEffect(() => { loop.importScan().then(setScan).catch((e) => { setScan({ found: false, skills: [], mcp: [], hooks: [], plugins: [] }); setErr([String(e)]); }); }, []);

  const groups = GROUPS.filter((g) => !kinds || kinds.includes(g.kind));
  const items = (g: (typeof GROUPS)[number]): ScanItem[] => scan?.[g.key] ?? [];
  const all = groups.flatMap((g) => items(g).map((i) => ({ g, i })));
  const toggle = (s: string) => setPicked((p) => (p.includes(s) ? p.filter((x) => x !== s) : [...p, s]));
  const runs = all.filter(({ g, i }) => g.runs && picked.includes(sig(g.kind, i.id)));
  const go = async () => {
    setBusy(true); setErr([]);
    try {
      const r = await loop.importCommit(all.filter(({ g, i }) => picked.includes(sig(g.kind, i.id))).map(({ g, i }) => ({ kind: g.kind, id: i.id })));
      if (r.failed.length) setErr(r.failed.map((f) => `${f.id}：${f.error}`));
      if (r.done.length) ctx.toast(`导入了 ${r.done.length} 项`);
      if (r.done.length && !r.failed.length) onDone();
      else if (r.done.length) setPicked(picked.filter((p) => r.failed.some((f) => sig(f.kind as ImportKind, f.id) === p)));
    } catch (e) { setErr([String(e)]); } finally { setBusy(false); }
  };
  const empty = scan && !all.length;

  return (
    <Sheet icon="⇩" title="从 Claude Code 导入" sub="只读取 Claude Code 的文件夹，不会改动它们" width={700} onClose={onClose}
      foot={<>
        <span className="sp" />
        <button className="btn gh" onClick={onClose}>取消</button>
        <button className="btn pri" disabled={busy || !picked.length || (runs.length > 0 && !ack)} onClick={go}>{busy ? "导入中…" : `导入 ${picked.length} 项`}</button>
      </>}>
      <div className="inst">
        {!scan && <div className="dim">正在看 Claude Code 里有什么…</div>}
        {scan && !scan.found && <div className="dim set-empty">这台电脑上没有找到 Claude Code（~/.claude）。</div>}
        {scan?.found && empty && <div className="dim set-empty">Claude Code 里没有可以导入的{kinds?.length === 1 ? GROUPS.find((g) => g.kind === kinds[0])?.title : "东西"}。</div>}
        {groups.map((g) => items(g).length > 0 && (
          <div key={g.kind} className="imp-g">
            <h4 className="h4">{g.title} <span className="dim">{items(g).length}</span></h4>
            <div className="inst-list">
              {items(g).map((i) => {
                const s = sig(g.kind, i.id);
                return (
                  <label key={s} className={`inst-it ${picked.includes(s) ? "on" : ""} ${i.exists ? "imp-has" : ""}`}>
                    <input type="checkbox" checked={picked.includes(s)} disabled={i.exists} onChange={() => toggle(s)} />
                    <span className="inst-tx">
                      <span className="inst-n">{i.name}{i.exists && <span className="ktag">已有</span>}{g.runs && <span className="ktag amber">会运行命令</span>}</span>
                      <span className={`dim inst-d ${g.runs ? "mono" : ""}`}>{i.detail || "（没有说明）"}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        ))}
        {runs.length > 0 && (
          <label className="inst-ow mcp-ack">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            <span>我看过了：导入后，上面标着「会运行命令」的 {runs.length} 项会被允许在我的电脑上运行，它们能读写我的文件、联网</span>
          </label>
        )}
        {err.map((e, i) => <div key={i} className="down inst-err"><UserError error={e} /></div>)}
        <div className="src">导入的技能和 Loop 自己的技能放在一起；插件导入后默认开着，它带的程序要你在「插件」页看过命令再允许。</div>
      </div>
    </Sheet>
  );
}
