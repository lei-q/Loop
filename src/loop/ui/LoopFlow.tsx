import { useViewState } from "../../../spaces/sdk";
import type { Ctx, Nav } from "../LoopApp";
import type { TodayView } from "../api";
import { phase, stamp, type Work } from "../cycle";
import { Avatar } from "./Platform";
import { Icon, type IconName } from "./icons";
import "./loop-flow.css";

type Stage = { label: string; icon: IconName; states: string[]; space: string; target: string; tab?: string };
const stages: Stage[] = [
  { label: "发现", icon: "search", states: ["idea"], space: "creative", target: "创意橱窗" },
  { label: "判断", icon: "target", states: ["strategy", "alert"], space: "topic", target: "选题" },
  { label: "产出", icon: "edit", states: ["waiting", "generating", "review"], space: "aigc", target: "AIGC" },
  { label: "执行", icon: "send", states: ["approved", "preparing", "queued"], space: "broadcast", target: "分发" },
  { label: "核实", icon: "check", states: ["verify", "failed"], space: "broadcast", tab: "log", target: "发布记录" },
  { label: "复盘", icon: "database", states: ["tracking", "followup", "reviewed", "declined", "closed"], space: "ops", tab: "monitor", target: "数据监测" },
];

function destination(w: Work): Nav {
  if (w.state === "approved") {
    return { page: "space", id: "broadcast", workId: w.id, sourceAccountId: w.accountId, sourceRevision: w.revision };
  }
  if (w.state === "verify") {
    return { page: "space", id: "broadcast", tab: "log", focus: "cycle-" + w.id };
  }
  if (["tracking", "followup", "reviewed", "declined", "closed"].includes(w.state)) {
    return { page: "space", id: "ops", tab: "monitor", focus: "monitor-" + w.accountId };
  }
  return { page: "space", id: "ops", tab: "work", workIds: [w.id] };
}

const title = (w: Work) => w.title || w.topic || "未命名内容";

export function LoopFlow({ ctx, data }: { ctx: Ctx; data: TodayView }) {
  const [expanded, expand] = useViewState("today.goals", false);
  const accounts = new Set(data.accounts.map(a => a.id));
  const work = (data.cycle?.work ?? []).filter(w => accounts.has(w.accountId));
  const pending = new Set([...data.asks, ...data.drafts].map(item => item.id));
  const groups = stages.map(stage => ({
    ...stage, items: work.filter(w => stage.states.includes(w.state)),
  }));
  const rows = data.accounts.map(account => {
    const plan = data.cycle?.plans.find(p => p.accountId === account.id);
    const items = groups.flatMap(group => group.items.filter(w => w.accountId === account.id));
    const goal = account.goal?.trim() || "未设置运营目标";
    const monitor = !plan ? "" : plan.goal !== account.goal ? "目标已更新，待确认复盘设置"
      : plan.enabled ? "下次复盘 " + stamp(plan.nextAt) : "复盘已暂停";
    return { account, goal, monitor, items };
  });
  const discuss = () => ctx.openChat({
    key: "today.loop-flow", title: "账号目标与进展",
    evidence: rows.map(({ account, goal, monitor, items }) => [
      account.handle, goal, monitor, account.statusNote,
      ...items.map(w => [phase[w.state], title(w), w.error || w.evidence].filter(Boolean).join(" · ")),
    ].filter(Boolean).join(" · ")).join("\n"),
    prompt: "请按账号说明当前目标、进展和需要我决定的事，先讨论，不执行操作。",
  });

  return <section className="loop-flow" aria-label="运营闭环">
    <div className="loop-flow-bar">
      <h2>运营闭环</h2>
      <ol aria-label="运营闭环阶段">
        {groups.map(({ label, icon, items, space, tab, target }, index) => {
          const running = items.some(w => ["generating", "preparing"].includes(w.state));
          const attention = items.some(w => pending.has(w.id) || (w.draftId && pending.has(w.draftId)));
          const tone = items.some(w => w.state === "failed") ? "failed" : attention ? "attention" : running ? "running" : "idle";
          const nav: Nav = !items.length ? { page: "space", id: space, tab }
            : items.length === 1 ? destination(items[0])
            : { page: "space", id: "ops", tab: "work", workIds: items.map(w => w.id) };
          const hint = items.length ? items.map(w => [w.handle, phase[w.state], title(w)].join(" · ")).join("\n") : target;
          return <li key={label}>
            {index > 0 && <Icon name="arrowRight" size={14}/>}
            <button className="plain" data-tone={tone} title={hint} onClick={() => ctx.go(nav)}>
              <Icon name={icon} size={16}/>{label}
              {!!items.length && <b>{items.length}</b>}
            </button>
          </li>;
        })}
      </ol>
      <button className="plain" aria-expanded={expanded} aria-controls={expanded ? "today-goals" : undefined} onClick={() => expand(!expanded)}>
        账号目标<Icon name={expanded ? "chevronUp" : "chevronDown"} size={14}/>
      </button>
      <button className="plain" onClick={discuss}><Icon name="chat" size={16}/>问 Loop</button>
    </div>
    {expanded && <div id="today-goals" className="loop-flow-list">
      {rows.map(({ account, goal, monitor, items }) =>
        <article key={account.id} id={"flow-account-" + account.id}>
          <button className="plain flow-identity" onClick={() => ctx.go({ page: "acct", id: account.id, tab: "ov", focus: "account-goal" })}>
            <Avatar a={account} size={28}/>
            <span><b>{account.handle}</b><small>{goal}</small></span>
          </button>
          <div>
            {["bad", "paused"].includes(account.status) && <button className="plain flow-issue" onClick={() => ctx.go({page:"acct",id:account.id})}>
              {account.statusNote || "检查账号"}
            </button>}
            {items.map(w => <button className={`plain flow-work ${["reviewed", "declined", "closed"].includes(w.state) ? "is-finished" : ""}`} key={w.id} id={"flow-work-" + w.id}
              onClick={() => ctx.go(destination(w))}>
              <b>{phase[w.state]}</b><span>{title(w)}</span>
              {["reviewed", "declined", "closed"].includes(w.state) && <small>{w.lesson || w.feedback || w.verification || "结果已记录"}</small>}
              <Icon name="arrowRight" size={14}/>
            </button>)}
            {monitor && <button className="plain" onClick={() => ctx.go({page:"space",id:"ops",tab:"monitor",focus:"monitor-"+account.id})}>{monitor}</button>}
            {!items.length && !monitor && <button className="plain" onClick={() => ctx.go({page:"space",id:"ops",tab:"accounts",focus:"compare-"+account.id})}>查看账号表现</button>}
          </div>
        </article>)}
    </div>}
  </section>;
}
