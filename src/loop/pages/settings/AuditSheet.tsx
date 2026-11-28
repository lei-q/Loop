import { useEffect, useState } from "react";
import { AuditRow, loop, RISK, RiskLevel } from "../../api";
import { Sheet } from "../../ui/Sheet";
import { Tag } from "../../ui/kit";
import type { Ctx } from "../../LoopApp";

const DECISION: Record<string, [string, "mint" | "amber" | "red" | undefined]> = {
  auto: ["自动放行", "mint"], "allow-once": ["允许一次", undefined], "allow-thread": ["本话题允许", undefined],
  "allow-always": ["始终允许", "amber"], deny: ["已拒绝", "red"],
};
const when = (t: number) => {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

/** 调用记录: every call a tool from MCP made, newest first. Arguments are cut short and results are never kept. */
export function AuditSheet({ ctx, onClose }: { ctx: Ctx; onClose: () => void }) {
  const [rows, setRows] = useState<AuditRow[] | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const load = () => loop.auditTail(200).then(setRows).catch((e) => { setRows([]); ctx.toast(String(e), true); });
  useEffect(() => { load(); }, []);
  return (
    <Sheet icon="☰" title="调用记录" sub="MCP 的工具每被调用一次记一行：问了你没有、你怎么答的。参数只留前 200 个字，结果不留" width={760} onClose={onClose}
      foot={<>
        <button className="btn gh" onClick={load}>刷新</button>
        <span className="sp" />
        <button className="btn danger" disabled={!rows?.length} onClick={async () => { try { await loop.auditClear(); setRows([]); ctx.toast("记录清空了"); } catch (e) { ctx.toast(String(e), true); } }}>清空记录</button>
        <button className="btn" onClick={onClose}>关闭</button>
      </>}>
      {!rows && <div className="dim">读取中…</div>}
      {rows && !rows.length && <div className="dim set-empty">还没有记录。对话里用到 MCP 的工具后，这里就会有。</div>}
      <div className="aud">
        {rows?.map((r, i) => {
          const [label, tone] = DECISION[r.decision] ?? [r.decision, undefined];
          return (
            <div key={`${r.ts}-${i}`} className={`aud-r ${open === i ? "open" : ""}`} onClick={() => setOpen(open === i ? null : i)} role="button" tabIndex={0}
              onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setOpen(open === i ? null : i))}>
              <span className="aud-t mono">{when(r.ts)}</span>
              <span className="aud-n"><b>{r.tool}</b><span className="dim"> · {r.source.replace(/^mcp:/, "")}</span></span>
              <Tag>{RISK[r.level as RiskLevel] ?? r.level}</Tag>
              <Tag tone={tone}>{label}</Tag>
              <span className="aud-m dim mono">{r.isError ? "出错" : r.ms != null ? `${r.ms} ms` : ""}</span>
              {open === i && <pre className="aud-a" onClick={(e) => e.stopPropagation()}>{r.argsPreview || "（没有参数）"}{"\n"}<span className="dim">指纹 {r.argsHash}{r.scope === "errand" ? " · 手机任务" : ""}</span></pre>}
            </div>
          );
        })}
      </div>
    </Sheet>
  );
}
