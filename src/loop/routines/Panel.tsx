import { type ReactNode, useState } from "react";
import type { AccountView, JobTask } from "../api";
import { desktop, GoalPlan } from "../ui/CycleCard";
import type { Ctx } from "../LoopApp";
import { platformName } from "../ui/Platform";
import { Icon } from "../ui/icons";
import {
  compile,
  keyOf,
  active,
  asPatch,
  blocked,
  capabilities,
  copy,
  current,
  defaults,
  type Draft,
  jobs,
  keys,
  type Key,
  paused,
  planName,
  type Row,
  titles,
} from "./model";
import { Editor, summary } from "./Editor";
import { apply, describe, needsSma, catalog, offset, preferences, rowStatus, save, useBoard } from "./store";
import { suggest } from "./intent";

function openCell(r: Row, k: Key): Draft {
  return { ids: [r.id], expand: k, patch: { [k]: current(r, k) ?? defaults[k] }, title: "调整" + titles[k] };
}
function State({ row: r }: { row: Row }) {
  return (
    <span className={"rt-state " + (blocked(r) ? "warn" : rowStatus(r) === "运行中" ? "ok" : "")}>
      {rowStatus(r)}
    </span>
  );
}
export function RoutineCard({ ctx, account, tasks, renderJob, fallback }: {
  ctx: Ctx;
  account: AccountView;
  tasks: JobTask[];
  renderJob: (task: JobTask, managed?: boolean) => ReactNode;
  fallback: ReactNode;
}) {
  const id = account.id;
  const { board, error } = useBoard(ctx);
  const [draft, open] = useState<Draft>();
  const r = board?.rows.find((x) => x.id === id);
  if (!board && !error) return <div className="dim">正在读取托管安排…</div>;
  if (!r || !board || error) return <>{error && <p className="rt-alert">{error}</p>}{fallback}</>;
  const caps = capabilities(r.platform);
  const configured = caps.filter((k) => current(r, k));
  const template = copy(r);
  const working = caps.some((k) => active(r, k));
  if (!caps.length) return fallback;
  // The board describes rules, while assigned jobs carry per-task controls and history.
  // Join by id so manual and independent jobs with a similar title remain accessible.
  const byId = new Map(tasks.map(j => [j.id, j]));
  const groups = caps.filter(k => k === "review" || configured.includes(k)).map(k => {
    const members = jobs(r, k);
    const matches = members.flatMap(j => byId.get(j.id) ?? []);
    return { k, members, matches };
  });
  const managedIds = new Set(groups.flatMap(group => group.matches.map(j => j.id)));
  const independent = tasks.filter(j => !managedIds.has(j.id));
  const plan = ctx.today?.cycle?.plans.find(p => p.accountId === id);
  return (
    <section className="card op-block rt rt-card">
      <div className="rt-line">
        <Icon name="clock" />
        <b>日常托管</b>
        {!!Object.keys(template.rules).length && <small>{planName(r, catalog())}</small>}
        <State row={r} />
        <span className="sp" />
        <button className="plain" onClick={() => ctx.go({ page: "space", id: "ops", tab: "automation" })}>
          管理全部账号
        </button>
      </div>
      {!configured.length && <small>选择一套方案，核对后按手机当地时间执行。</small>}
      {groups.map(({ k, members, matches }) => {
        const review = k === "review";
        const changed = review && plan && plan.goal !== (account.goal ?? "");
        const state = changed ? "待确认" : !configured.includes(k) ? "未设置"
          : !active(r, k) ? "已暂停" : blocked(r) ? "需检查"
          : members.some(j => !j.enabled) ? "部分开启" : "已开启";
        return <details className="rt-task" key={k}>
          <summary className="rt-item">
            <span>{titles[k]}</span>
            <span>{review && !r.review ? "跟踪指标与数据授权" : summary(r, k, members.length > 1)}</span>
            <small>{state}<Icon name="chevronDown" size={14}/></small>
          </summary>
          {(review ? !account.goal && !changed : !matches.length) && <button className="btn sm" onClick={() => open(openCell(r, k))}>
            {review ? "设置复盘频率" : "调整安排"}
          </button>}
          {matches.map(j => renderJob(j, members.length === 1))}
          {review && <GoalPlan account={account} board={ctx.today?.cycle} actions={desktop(ctx)} embedded/>}
        </details>;
      })}
      <div className="rt-line">
        <button className="btn sm pri" onClick={() => open({ ids: [id] })}>
          {configured.length ? "调整方案" : "设置日常托管"}
        </button>
        {!!Object.keys(template.rules).length && (
          <button
            className="btn sm"
            onClick={() => open({ ids: [], template, patch: asPatch(template), title: "复制给其他账号" })}
          >
            复制给其他账号
          </button>
        )}
        {working && (
          <button className="btn sm gh" onClick={() => open({ ids: [id], mode: "pause" })}>
            暂停托管
          </button>
        )}
        {paused(r) && (
          <button className="btn sm" onClick={() => open({ ids: [id], mode: "resume" })}>
            恢复托管
          </button>
        )}
      </div>
      {independent.length > 0 && <div className="rt-independent">
        <small>单独安排 · 不随托管方案暂停或复制</small>
        {independent.map(j => renderJob(j))}
      </div>}
      {draft && <Editor ctx={ctx} initial={draft} rows={board.rows} close={() => open(undefined)} />}
    </section>
  );
}
export function RoutineTable({ ctx }: { ctx: Ctx }) {
  const { board, error } = useBoard(ctx);
  const [selected, select] = useState<string[]>([]);
  const [platform, filter] = useState("");
  const [group, groupBy] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [query, search] = useState("");
  const [draft, open] = useState<Draft>();
  const [, redraw] = useState(0);
  if (!board) return <p>{error || "正在读取托管安排…"}</p>;
  const prefs = preferences();
  const templates = catalog();
  const rows = board.rows.filter((r) => !platform || r.platform === platform);
  const visible = rows.filter(
    (r) =>
      (!group || group === rowStatus(r) || group === planName(r, templates) || group === "phone." + r.phone) &&
      [r.handle, r.topic, r.phone].join(" ").includes(query),
  );
  const eligible = visible.filter((r) => capabilities(r.platform).length);
  const ids = eligible.filter((r) => selected.includes(r.id)).map((r) => r.id);
  const available = keys.filter((k) => rows.some((r) => capabilities(r.platform).includes(k)));
  const configured = available.filter((k) => rows.some((r) => current(r, k)));
  const columns = showAll ? available : configured;
  const platforms = [...new Set(board.rows.map((r) => r.platform))];
  return (
    <section className="rt rt-table">
      <div className="rt-line">
        <h2>日常托管</h2>
        <small>
          {board.rows.filter((r) => rowStatus(r) === "运行中").length} / {board.rows.length} 个账号运行中
        </small>
        <span className="sp" />
        {available.length > configured.length && (
          <button className="btn sm" aria-pressed={showAll} onClick={() => setShowAll(!showAll)}>
            {showAll ? "只看已有安排" : "显示全部流程"}
          </button>
        )}
      </div>
      <div className="rt-line">
        <select
          aria-label="筛选平台"
          value={platform}
          onChange={(e) => {
            filter(e.target.value);
            select([]);
            groupBy("");
          }}
        >
          <option value="">全部平台</option>
          {platforms.map((p) => (
            <option key={p} value={p}>
              {platformName(p)}
            </option>
          ))}
        </select>
        <select
          aria-label="筛选分组"
          value={group}
          onChange={(e) => {
            groupBy(e.target.value);
            select([]);
          }}
        >
          <option value="">全部分组</option>
          {[...new Set(rows.flatMap((r) => [rowStatus(r), planName(r, templates)]))].map((g) => (
            <option key={g}>{g}</option>
          ))}
          {ctx.phones.map((p) => (
            <option key={p.id} value={"phone." + p.id}>
              手机 · {p.name}
            </option>
          ))}
        </select>
        <input
          type="search"
          placeholder="账号或定位"
          value={query}
          onChange={(e) => {
            search(e.target.value);
            select([]);
          }}
        />
        <span className="sp" />
        {ids.length > 0 && <>
          <small>已选 {ids.length}</small>
          <button className="btn sm pri" onClick={() => open({ ids, title: "批量调整" })}>
            批量调整
          </button>
          <button
            className="btn sm"
            onClick={() =>
              ctx.openChat({
                key: "ops.routines:" + ids.join(","),
                routineAccounts: ids,
                title: "调整日常托管",
                evidence: eligible
                  .filter((r) => ids.includes(r.id))
                  .map((r) => r.handle)
                  .join("、"),
                prompt: "这些账号的日常托管，",
              })
            }
          >
            和 Loop 调整
          </button>
          <button className="btn sm" onClick={() => open({ ids, mode: "pause" })}>
            暂停
          </button>
          <button className="btn sm" onClick={() => open({ ids, mode: "resume" })}>
            恢复
          </button>
        </>}
      </div>
      <div className="rt-scroll">
        <table>
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="全选当前账号"
                  checked={!!eligible.length && ids.length === eligible.length}
                  onChange={(e) => select(e.target.checked ? eligible.map((r) => r.id) : [])}
                />
              </th>
              <th>账号</th>
              <th>方案</th>
              {columns.map((k) => (
                <th key={k}>{titles[k]}</th>
              ))}
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((r) => (
              <tr key={r.id}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={"选择 " + r.handle}
                    disabled={!capabilities(r.platform).length}
                    checked={ids.includes(r.id)}
                    onChange={(e) => select(e.target.checked ? [...ids, r.id] : ids.filter((id) => id !== r.id))}
                  />
                </td>
                <td>
                  <button className="plain" onClick={() => ctx.go({ page: "acct", id: r.id })}>
                    <b>{r.handle}</b>
                    <small>
                      {platformName(r.platform)} · {ctx.phones.find((p) => p.id === r.phone)?.name ?? r.phone}
                    </small>
                  </button>
                </td>
                <td>
                  <button
                    className="plain"
                    disabled={!capabilities(r.platform).length}
                    onClick={() => open({ ids: [r.id] })}
                  >
                    {planName(r, templates)}
                  </button>
                </td>
                {columns.map((k) => (
                  <td key={k}>
                    {capabilities(r.platform).includes(k) ? (
                      <button
                        className={"plain " + (active(r, k) ? "" : "rt-muted")}
                        aria-label={r.handle + " " + titles[k]}
                        title={current(r, k) ? summary(r, k) : "添加" + titles[k]}
                        onClick={() => open(openCell(r, k))}
                      >
                        {active(r, k)
                          ? summary(r, k).split(" · ")[0].replace("每天 ", "")
                          : current(r, k)
                            ? "已停用"
                            : "＋"}
                      </button>
                    ) : (
                      <span className="rt-muted">—</span>
                    )}
                  </td>
                ))}
                <td>
                  <State row={r} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!visible.length && <p>当前筛选下没有账号。</p>}
      <details>
        <summary>模板与新账号默认方案</summary>
        <div className="rt-line">
          <button className="btn sm" onClick={() => open({ ids: [], newTemplate: true, title: "新建模板" })}>
            新建模板
          </button>
          <button
            className="btn sm"
            onClick={() => open({ ids: [], saveDefault: platform || "xhs", title: "新账号的默认方案" })}
          >
            接入默认方案
          </button>
        </div>
        {prefs.templates.map((t) => (
          <div className="rt-line" key={t.name}>
            <b>{t.name}</b>
            <button className="btn sm" onClick={() => open({ ids, template: t, patch: asPatch(t) })}>
              应用
            </button>
            <button
              className="btn sm gh"
              onClick={() => {
                prefs.templates = prefs.templates.filter((x) => x !== t);
                save(prefs);
                redraw((n) => n + 1);
              }}
            >
              移除模板
            </button>
          </div>
        ))}
        {Object.entries(prefs.defaults).map(([p, t]) => (
          <div key={p} className="rt-line">
            {platformName(p)} · {t.name}
            <button
              className="btn sm gh"
              onClick={() => {
                delete prefs.defaults[p];
                save(prefs);
                redraw((n) => n + 1);
              }}
            >
              恢复初始设置
            </button>
          </div>
        ))}
      </details>
      {draft && (
        <Editor
          ctx={ctx}
          rows={board.rows}
          initial={draft}
          close={() => open(undefined)}
          done={() => {
            select([]);
            redraw((n) => n + 1);
          }}
        />
      )}
    </section>
  );
}

export function RoutineTips({ ctx }: { ctx: Ctx }) {
  const { board } = useBoard(ctx);
  const [draft, open] = useState<Draft>();
  const [, redraw] = useState(0);
  const [busy, wait] = useState(false);
  if (!board || !ctx.installed.includes("ops")) return null;
  const prefs = preferences();
  const suggestions = suggest(board, (p) => offset(ctx, p)).filter((s) => !(prefs.hidden[s.id] > Date.now()));
  return (
    <>
      {suggestions.slice(0, 3).map((s) => {
        const changes = board.rows.filter((r) => s.draft.ids.includes(r.id)).map((r) => compile(r, s.draft));
        const direct =
          !!s.draft.template &&
          changes.length <= 3 &&
          !needsSma(ctx, changes) &&
          changes.every(
            (c) =>
              !c.before.jobs.length &&
              c.edits.length &&
              c.edits.every((e) => e.enabled && e.skill !== "xhs.reply_comments"),
          );
        return (
          <section className="rt rt-tip card op-block" key={s.id}>
            <div className="rt-line">
              <Icon name="spark" />
              <b>{s.title}</b>
            </div>
            <div>{s.body}</div>
            {direct &&
              changes.map((c) => (
                <small key={c.before.id}>
                  {c.before.handle} · {platformName(c.before.platform)}　
                  {c.edits
                    .map(
                      (e) =>
                        titles[keyOf(e.skill)] +
                        " " +
                        describe(keyOf(e.skill), e) +
                        (e.topics ? " · " + e.topics.join("、") : ""),
                    )
                    .join("，")}
                </small>
              ))}
            <div className="rt-line">
              <button className="btn sm" onClick={() => open(s.draft)}>
                查看建议
              </button>
              {direct && (
                <button
                  className="btn sm pri"
                  disabled={busy}
                  onClick={async () => {
                    wait(true);
                    try {
                      await apply(changes);
                      ctx.toast("已应用到 " + changes.length + " 个账号");
                    } catch (e) {
                      ctx.toast(String(e), true);
                    } finally {
                      ctx.refresh();
                      wait(false);
                    }
                  }}
                >
                  一键应用
                </button>
              )}
              <button
                className="btn sm gh"
                onClick={() => {
                  prefs.hidden[s.id] = Date.now() + 7 * 86400000;
                  save(prefs);
                  redraw((n) => n + 1);
                }}
              >
                7 天内不再提醒
              </button>
            </div>
          </section>
        );
      })}
      {draft && <Editor ctx={ctx} rows={board.rows} initial={draft} close={() => open(undefined)} />}
    </>
  );
}
