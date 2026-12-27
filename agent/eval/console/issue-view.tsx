import { useState, useEffect, useRef } from "react";
import { clusters } from "./quality";
import { Path } from "./paths";
import { path, name, kindNames } from "./diagnose";
import type { Store, Intervention } from "./domain";
const titles = { todo: "待处理", working: "处理中", retest: "待复测", resolved: "已解决", dismissed: "无需处理" };
type Props = {
  s: Store;
  demo: boolean;
  go: (tab: number, id?: number) => void;
  save: (a: unknown, message: string) => Promise<boolean>;
  manage: (id: string, context: string) => void;
  device: () => void;
  selection: number;
  select: (id: number) => void;
  notes: Record<number, string>;
  change: (id: number, note: string) => void;
};
export function Issues({ s, demo, go, save, manage, device, selection, select, notes, change }: Props) {
  const [scope, filter] = useState("open"),
    [copied, copy] = useState(""),
    [busy, wait] = useState(false);
  const history = new Map<number, Intervention>();
  for (const record of s.interventions ?? []) history.set(record.id, record);
  const rows = clusters(s).flatMap((group) =>
    group.members.map((x) => {
      const prev = history.get(x.id);
      const state: keyof typeof titles =
        prev?.revision === x.revision && prev.count === x.count ? prev.state : "todo";
      return { x, state, group, closed: state === "resolved" || state === "dismissed" };
    }),
  );
  const open = rows.filter((r) => !r.closed);
  const active = rows.find((r) => r.x.id === selection);
  const view = active ? (active.closed ? "closed" : "open") : scope;
  const visible = view === "open" ? open : rows.filter((r) => r.closed);
  const row = active ?? visible[0];
  const x = row?.x;
  const list = useRef<HTMLElement>(null);
  useEffect(() => {
    const item = list.current?.querySelector("button[aria-pressed=true]");
    if (!list.current || !item) return;
    const box = list.current.getBoundingClientRect(),
      rect = item.getBoundingClientRect();
    if (rect.top < box.top || rect.bottom > box.bottom) list.current.scrollTop += rect.top - box.top;
  }, [x?.id, view]);
  const steps = x ? path(x) : [],
    failed = steps.find((t) => t.status === "failed");
  const skills = Array.from(
    new Set(
      steps
        .filter((t) => ["selected", "skill", "file"].includes(t.kind) && !t.id.includes(":") && t.id !== "unknown")
        .map((t) => t.id),
    ),
  );
  const note = notes[x?.id] || "";
  const proof = x ? (s.interventions ?? []).filter((i) => i.id === x.id).reverse() : [];
  async function record(state: Intervention["state"]) {
    wait(true);
    try {
      if (
        await save(
          { type: "intervention", id: x.id, revision: x.revision, count: x.count, state, note },
          "已登记为" + titles[state],
        )
      ) {
        change(x.id, "");
        select(x.id);
        copy("");
      }
    } finally {
      wait(false);
    }
  }
  const briefing = x
    ? [
        "LOOP 调试台 · 案例 #" + x.id + " · " + row.group.label,
        "记录 " + x.count + " 次",
        failed ? "首个报错 " + kindNames[failed.kind] + " " + failed.id : "未记录明确的失败步骤",
        skills.length ? "关联技能 " + skills.join("、") : "无可关联的内置技能",
        "建议核对 " + row.group.fix,
        "请分析可能原因、最小修复和复测方法。",
      ].join("\n")
    : "";
  return (
    <div className="iq">
      <div className="iq-top">
        <div className="filters">
          {[
            ["open", "待处理与复测", open.length],
            ["closed", "已归档", rows.length - open.length],
          ].map(([id, label, n]) => (
            <button
              key={id}
              aria-pressed={view === id}
              onClick={() => {
                filter(String(id));
                select(0);
                copy("");
              }}
            >
              {label} <b>{n}</b>
            </button>
          ))}
        </div>
        <small>{demo ? "示例案例 · 处理记录与本地隔离" : "本机案例 · 处理状态仅保存在本地"}　按案例计数</small>
      </div>
      {!x ? (
        <div className="source">
          <div>
            <b>{view === "closed" ? "暂无已归档案例" : "暂无待处理案例"}</b>
            <p>可从案例抽查同步本机记录，或到测试设备查看同事的失败日志。</p>
          </div>
          <button onClick={() => go(0)}>案例抽查</button>
          <button onClick={device}>查看测试设备</button>
        </div>
      ) : (
        <div className="layout versions">
          <aside ref={list} className="iq-list">
            {visible.map(({ x: y, group, state }) => (
              <button
                className="item"
                key={y.id}
                aria-pressed={x.id === y.id}
                onClick={() => {
                  select(y.id);
                  copy("");
                }}
              >
                <div>
                  <span>
                    #{y.id}　{group.label}
                  </span>
                  <em>{titles[state]}</em>
                </div>
                <p>{y.question}</p>
                <small>
                  {y.count} 次 · {y.version || "版本未知"}
                </small>
              </button>
            ))}
          </aside>
          <section>
            <div className="iq-top">
              <b>
                #{x.id}　{row.group.label}
              </b>
              <span className="tag">{titles[row.state]}</span>
            </div>
            <h2>{x.question}</h2>
            <p>
              <b>实际结果　</b>
              {x.observed || "未记录回答"}
            </p>
            {(x.answer || x.correction || x.reason) && (
              <p>
                <b>纠正依据　</b>
                {x.answer || x.correction || x.reason}
              </p>
            )}
            <div className="iq-step">
              <b>
                {row.closed
                  ? "已归档"
                  : row.state === "retest"
                    ? "下一步 · 用原问题复测"
                    : failed
                      ? "先查报错位置"
                      : "先核对回答和调用记录"}
              </b>
              <p>
                {row.closed
                  ? proof[0]?.note
                  : row.state === "retest"
                    ? "重跑原问题和一条正常用例，核对实际回答与调用记录。"
                    : failed
                      ? kindNames[failed.kind] + " · " + name(failed.id) + "。" + row.group.fix
                      : row.group.fix}
              </p>
              <div className="row">
                <button
                  onClick={() => {
                    select(x.id);
                    go(0, x.id);
                  }}
                >
                  查看并纠正案例
                </button>
                <button
                  onClick={() => {
                    select(x.id);
                    go(9);
                  }}
                >
                  实时追踪
                </button>
                <button
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(briefing);
                      copy("已复制问题摘要，可粘贴到 Codex。未附问答原文。");
                    } catch {
                      copy("复制失败，请展开下方摘要手动复制。");
                    }
                  }}
                >
                  复制给 Codex
                </button>
              </div>
              {copied && <small role="status">{copied}</small>}
              <details>
                <summary>查看复制范围和调用证据</summary>
                <p>{briefing}</p>
                <Path x={x} />
              </details>
            </div>
            {!!skills.length && (
              <>
                <div className="row">
                  {skills.map((id) => (
                    <button
                      key={id}
                      onClick={() => {
                        select(x.id);
                        manage(id, "案例 #" + x.id + " · " + row.group.label + " · 关联技能 " + id);
                      }}
                    >
                      查看技能 · {id}
                    </button>
                  ))}
                </div>
                <small>关联只代表这条记录经过了该技能。请核对调用条件后再决定是否修改。</small>
              </>
            )}
            <div className="iq-notes">
              <label>
                {row.state === "retest" ? "复测结果" : "处理记录"}
                <textarea
                  aria-label={row.state === "retest" ? "复测结果" : "处理记录"}
                  rows={2}
                  maxLength={1000}
                  value={note}
                  onChange={(e) => change(x.id, e.target.value)}
                  placeholder={
                    row.state === "retest"
                      ? "记录复测版本、原问题和正常用例的结果"
                      : "记录采取的措施或无需处理的依据，避免填写私人信息"
                  }
                />
              </label>
              <div className="row">
                {row.state !== "working" && (
                  <button disabled={busy} onClick={() => record("working")}>
                    {row.closed ? "重新打开" : row.state === "retest" ? "复测未通过" : "开始处理"}
                  </button>
                )}
                {!row.closed && (
                  <>
                    <button
                      className="primary"
                      disabled={busy || !note.trim()}
                      onClick={() => record(row.state === "retest" ? "resolved" : "retest")}
                    >
                      {row.state === "retest" ? "复测通过，归档" : "记录措施，待复测"}
                    </button>
                    <button disabled={busy || !note.trim()} onClick={() => record("dismissed")}>
                      无需处理
                    </button>
                  </>
                )}
              </div>
              {proof.length > 0 && (
                <details open>
                  <summary>处理历史 · {proof.length}</summary>
                  {proof.map((p, i) => (
                    <p key={i}>
                      <small>
                        {new Date(p.at).toLocaleString("zh-CN")} · {titles[p.state]}
                      </small>
                      　{p.note}
                    </p>
                  ))}
                </details>
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
