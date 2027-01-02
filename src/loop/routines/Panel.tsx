import { type ReactNode, useState } from "react";
import { Sheet } from "../ui/Sheet";
import { schedText, type AccountView, type JobTask } from "../api";
import { desktop, GoalPlan } from "../ui/CycleCard";
import type { Ctx } from "../LoopApp";
import { platformName } from "../ui/Platform";
import { Icon } from "../ui/icons";
import { UserError } from "../ui/developerMode";
import {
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
import { describe, catalog, offset, preferences, rowStatus, save, useBoard } from "./store";
import { proposePlan, recommend, suggest } from "./intent";

function openCell(r: Row, k: Key): Draft {
  return { ids: [r.id], expand: k, patch: { [k]: current(r, k) ?? defaults[k] }, title: "调整" + titles[k] };
}
function State({ row: r }: { row: Row }) {
  return (
    <span className={"rt-state " + (blocked(r) ? "warn" : rowStatus(r) === "运行中" ? "ok" : "")}>
      {rowStatus(r)==="运行中"?"已开启":rowStatus(r)}
    </span>
  );
}
export function RoutineCard({ ctx, account, tasks, renderJob, fallback }: {
  ctx: Ctx;
  account: AccountView;
  tasks: JobTask[];
  renderJob: (task: JobTask, managed?: boolean, workload?: ReactNode) => ReactNode;
  fallback: ReactNode;
}) {
  const id = account.id;
  const { board, error } = useBoard(ctx);
  const [draft, open] = useState<Draft>();
  const [detail, inspect] = useState<Key | "manage" | "independent">();
  const r = board?.rows.find((x) => x.id === id);
  if (!board && !error) return <div className="dim">正在读取托管安排…</div>;
  if (!r || !board || error) return <>{error && <p className="rt-alert"><UserError error={error} /></p>}{fallback}</>;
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
  const proposal = recommend(r);
  const advice = suggest({rows:[r], activity:board.activity}, p=>offset(ctx,p))
    .find(s=>s.draft.expand==="reply");
  const plan = ctx.today?.cycle?.plans.find(p => p.accountId === id);
  const changedGoal = !!plan && plan.goal !== (account.goal ?? "");
  const replies = jobs(r,"reply").filter(j=>j.enabled);
  const reviewNote = changedGoal ? "目标已变化，请在运营复盘中重新确认。" : "";
  const pending = ctx.today?.drafts.filter(d=>d.accountId===id && d.kind==="reply").length ?? 0;
  const participation = [...new Set(replies.map(j=>j.trust==="auto"?"匹配规则的评论会自动回复。":j.trust==="sample"?"匹配规则的回复抽查 20%。":"评论回复逐条由你确认。"))].join("");
  const diagnosis = blocked(r) ? proposal.reason : reviewNote || (r.hold.until ? "临时精简至 "+new Date(r.hold.until).toLocaleString()+"（电脑时间）。" :
    paused(r) ? proposal.reason : advice?.body);
  const draftPlan = proposePlan(board.rows,[id]);
  const latest = ctx.today?.cycle?.reviews.filter(x=>x.accountId===id && x.goal===(account.goal??"")).sort((a,b)=>b.at-a.at)[0];
  const results = tasks.filter(t=>managedIds.has(t.id));
  const trend = account.weekDelta!=null && account.previousWeekDelta!=null
    ? "近 7 天粉丝净增 "+account.weekDelta.toLocaleString()+"，前 7 天为 "+account.previousWeekDelta.toLocaleString()+"。" : "";
  const proposed = !configured.length && !blocked(r) && !!Object.keys(proposal.patch).length;
  const opportunity = working && !proposed && !paused(r) && !blocked(r) && !advice && !changedGoal && !!Object.keys(proposal.patch).length;
  const description = diagnosis || (proposed ? proposal.reason : latest?.strategy || trend || (account.topic?"围绕「"+account.topic+"」开展日常工作。":"按手机当地时间执行。"));
  const discuss=()=>ctx.openChat({key:"ops.plan:"+id,title:"调整运营方案",accountId:id,routineAccounts:[id],
    evidence:[account.handle,account.goal,description,...configured.map(k=>titles[k]+" "+summary(r,k))].filter(Boolean).join(" · "),
    prompt:"请帮我调整运营方案，"});
  const group=groups.find(g=>g.k===detail);
  const close=()=>inspect(undefined);
  const edit=(value:Draft)=>{close();open(value)};
  const draftCount=ctx.today?.drafts.filter(d=>d.accountId===id && d.kind==="caption").length??0;
  const amount=(k:Key)=>{
    const v=proposed?proposal.patch[k]:current(r,k);
    if(!v)return "—";
    if(k==="review")return r.review?.collect?"含数据采集":"仅已有数据";
    if(jobs(r,k).length>1)return jobs(r,k).length+" 项安排";
    if(v.count)return "最多 "+v.count+(k==="reply"?" 条":" 篇");
    if(v.seconds)return v.seconds%60===0?v.seconds/60+" 分钟":v.seconds+" 秒";
    return "—";
  };
  const menu=(label:string,action:()=>void,hint?:string)=>
    <button className="plan-link" onClick={action}><span>{label}</span><small>{hint}</small><Icon name="arrowRight" size={14}/></button>;
  return (
    <section className="card op-block rt rt-card">
      <div className="rt-line">
        <b className="rt-heading">当前安排</b><State row={r}/><span className="sp"/>
        <button className="btn sm" onClick={()=>inspect("manage")}>调整安排</button>
      </div>
      <div className="rt-purpose">
        <div><small>运营目标</small><button className="plain" onClick={()=>ctx.go({page:"acct",id,tab:"ov",focus:"account-goal"})}>{account.goal || "去设置目标"} ›</button></div>
        <div><small>{proposed || advice?"Loop 建议":latest && !diagnosis?"最近复盘":"当前情况"}</small><span>{description}</span></div>
        {participation && <div><small>回复权限</small><span>{participation}</span></div>}
        {results.length>0 && <div><small>近 30 天</small><span>方案内任务共运行 {results.reduce((n,t)=>n+t.runs30d,0)} 次，成功 {results.reduce((n,t)=>n+t.ok30d,0)} 次</span></div>}
      </div>
      <div className="plan-list">
        <div className="plan-grid plan-labels"><span>{proposed?"建议工作":"日常工作"}</span><span>执行时间</span><span>每次工作量</span><span>状态</span></div>
        {caps.filter(k=>proposed?!!proposal.patch[k] || k==="review":configured.includes(k)||k==="review").map(k=>{
          const v=proposed?proposal.patch[k]:current(r,k);
          const times=jobs(r,k);
          const frequency=times.length>1?times.map(j=>schedText(j.schedule)).join("、"):
            !v?"—":k==="review" && !proposed && r.review?.hours===168 && !r.review.sunday?"每 7 天":describe(k,{schedule:v.schedule});
          const state=proposed&&v?"待确认":k==="review" && changedGoal?"待确认":!v?"未设置":
            !active(r,k)?"已暂停":blocked(r)?"需检查":times.some(j=>!j.enabled)?"部分开启":"已开启";
          return <button key={k} className="plan-grid rt-task" onClick={()=>proposed && v && k!=="review"?edit(draftPlan):inspect(k)}>
            <span>{titles[k]}</span><span>{frequency}</span><span>{amount(k)}</span><span>{state}</span><Icon name="arrowRight" size={14}/>
          </button>;
        })}
      </div>
      <div className="plan-links">
        {proposed && menu("核对并开启",()=>edit(draftPlan),"确认后生效")}
        {opportunity && menu("查看补充建议",()=>edit(draftPlan),proposal.reason)}
        {advice && diagnosis===advice.body && menu("查看调整建议",()=>edit(advice.draft),"评论检查")}
        {pending>0 && menu("确认回复",()=>ctx.go({page:"today",focus:"todo-"+id}),pending+" 份草稿")}
        {draftCount>0 && menu("审核稿件",()=>ctx.go({page:"acct",id,tab:"content"}),draftCount+" 份稿件")}
        {!!independent.length && menu("单独安排",()=>inspect("independent"),independent.length+" 项，不随方案暂停")}
      </div>
      {detail==="manage" && <Sheet icon="◷" title="管理方案" sub={account.handle} width={480} onClose={close}>
        <div className="plan-links">
          {menu("和 Loop 调整方案",()=>{close();discuss()})}
          {menu("详细设置",()=>edit({ids:[id],title:"调整运营方案"}))}
          {!!Object.keys(template.rules).length && menu("复制给其他账号",()=>edit({ids:[],template,patch:asPatch(template),title:"复制给其他账号"}))}
          {working && menu("暂停自动执行",()=>edit({ids:[id],mode:"pause"}))}
          {paused(r) && menu("恢复自动执行",()=>edit({ids:[id],mode:"resume"}))}
          {menu("管理全部账号",()=>ctx.go({page:"space",id:"ops",tab:"automation"}))}
        </div>
      </Sheet>}
      {detail==="independent" && <Sheet icon="◷" title="单独安排" sub="不随运营方案暂停或复制" width={680} onClose={close}>
        <div className="rt-independent">{independent.map(j=>renderJob(j))}</div>
      </Sheet>}
      {group && <Sheet icon="◷" title={titles[group.k]} sub={account.handle+" · "+summary(r,group.k)} width={650} onClose={close}>
        <div className="rt rt-detail">
          {!group.matches.length && group.k!=="review" && menu("调整安排",()=>edit(openCell(r,group.k)))}
          {group.k==="review" && !account.goal && !changedGoal && menu("设置复盘频率",()=>edit(openCell(r,"review")))}
          {group.matches.map(j=>renderJob(j,group.members.length===1,
            group.members.length===1 && j.enabled && amount(group.k)!=="—" && menu("调整工作量",()=>edit({...openCell(r,group.k),title:"调整工作量",workloadOnly:true}),amount(group.k))))}
          {group.k==="review" && <GoalPlan account={account} board={ctx.today?.cycle} actions={desktop(ctx)} embedded/>}
        </div>
      </Sheet>}
      {draft && <Editor ctx={ctx} initial={draft} rows={board.rows} fixedAccount={draft.ids.length===1} close={()=>open(undefined)}/>}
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
  const [batch, setBatch] = useState(false);
  const [managing, manage] = useState(false);
  if (!board) return error ? <p><UserError error={error} /></p> : <p>正在读取托管安排…</p>;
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
  const supported=board.rows.filter(r=>capabilities(r.platform).length);
  const needing=supported.filter(r=>blocked(r)||rowStatus(r)==="未设置");
  const suggestions=suggest(board,p=>offset(ctx,p)).filter(s=>s.draft.expand==="reply");
  const missing=supported.filter(r=>rowStatus(r)==="未设置");
  const declining=(ctx.today?.accounts??[]).filter(a=>a.weekDelta!=null && a.weekDelta<0 && a.previousWeekDelta!=null && a.previousWeekDelta<0);
  const proposeMissing=()=>open(proposePlan(board.rows,missing.map(r=>r.id)));
  return (
    <section className="rt rt-table">
      <div className="rt-line">
        <h2>运营方案</h2>
        <small>
          {supported.filter((r) => rowStatus(r) === "运行中").length} / {supported.length} 个账号已开启 · {missing.length} 个待安排 · {needing.length-missing.length} 个需检查
        </small>
        <span className="sp" />
        <button className="btn sm" onClick={()=>{setBatch(!batch);select([])}}>{batch?"返回方案概览":"批量管理"}</button>
        {batch && available.length > configured.length && (
          <button className="btn sm" aria-pressed={showAll} onClick={() => setShowAll(!showAll)}>
            {showAll ? "只看已有安排" : "显示全部流程"}
          </button>
        )}
      </div>
      {!batch ? <>
        {!!missing.length && <button className="plan-link" onClick={proposeMissing}><span>查看建议方案</span><small>{missing.length} 个账号待安排</small><Icon name="arrowRight" size={14}/></button>}
        {!!declining.length && <button className="plan-link" onClick={()=>ctx.openChat({key:"ops.decline",title:"分析粉丝变化",
            evidence:declining.map(a=>a.handle+" · 前 7 天 "+a.previousWeekDelta+"，近 7 天 "+a.weekDelta).join("；"),
            prompt:"请结合已有数据分析这些账号连续两周粉丝减少的原因，给出可以验证的调整建议。"})}><span>和 Loop 分析</span><small>{declining.length} 个账号连续两周粉丝净减少</small><Icon name="arrowRight" size={14}/></button>}
        {suggestions.map(s=><button key={s.id} className="plan-link" onClick={()=>open(s.draft)}><span>{s.title}</span><small>{s.body}</small><Icon name="arrowRight" size={14}/></button>)}
        {[...board.rows].sort((a,b)=>Number(needing.includes(b))-Number(needing.includes(a))).map(r=>{
          const account=ctx.today?.accounts.find(a=>a.id===r.id);
          const caps=capabilities(r.platform);
          const items=caps.filter(k=>active(r,k)).map(k=>titles[k]);
          return <button className="plain rt-overview" key={r.id} onClick={()=>ctx.go({page:"acct",id:r.id,tab:"jobs"})}>
            <span><b>{r.handle}</b><small>{platformName(r.platform)}</small></span>
            <span>{account?.goal || "未设置目标"}<small>{account?.statusNote || items.join("、") || (caps.length?"暂无运行中的安排":"暂不支持定期工作")}</small></span>
            <State row={r}/><Icon name="arrowRight" size={14}/>
          </button>
        })}
        {!board.rows.length && <p>添加手机账号后可制定运营方案。</p>}
      </> : <>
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
                title: "调整运营方案",
                evidence: eligible
                  .filter((r) => ids.includes(r.id))
                  .map((r) => r.handle)
                  .join("、"),
                prompt: "这些账号的运营方案，",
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
                  <button className="plain" onClick={() => ctx.go({ page: "acct", id: r.id, tab:"jobs" })}>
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
      <button className="plan-link" onClick={()=>manage(true)}>模板与新账号默认方案<small>{prefs.templates.length} 个模板</small><span>›</span></button>
      {managing && !draft && <Sheet icon="◷" title="模板与新账号默认方案" width={580} onClose={()=>manage(false)}>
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
      </Sheet>}
      </>}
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
  if (!board || !ctx.installed.includes("ops")) return null;
  const prefs = preferences();
  const suggestions = suggest(board, (p) => offset(ctx, p)).filter((s) => !(prefs.hidden[s.id] > Date.now()));
  return (
    <>
      {suggestions.slice(0, 3).map((s) => {
        return (
          <section className="rt rt-tip card op-block" key={s.id}>
            <div className="rt-line">
              <Icon name="spark" />
              <b>{s.title}</b>
            </div>
            <div>{s.body}</div>
            <div className="rt-line">
              <button className="btn sm" onClick={() => open(s.draft)}>
                查看建议
              </button>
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
