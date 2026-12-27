import { useEffect, useState } from "react";
import type { Store, Asset } from "./domain";
import type { Row } from "./skill-library";
import type { LensList } from "./lens-api";
import { clusters } from "./quality";
import { useAssets } from "./asset-view";
import { candidate, validRevision, taskId, type Task } from "./work";

const stages = ["待处理问题", "待审核修改", "待验证结果", "已归档"];
const stage = { open: 0, review: 1, test: 2, closed: 3 };
const actions: Record<string, string> = {
  note: "保存讨论",
  submit: "提交审核",
  approve: "审核通过，去复测",
  return: "退回修改",
  fail: "复测失败，退回",
  pass: "复测通过，归档",
  dismiss: "无需修改，归档",
  reopen: "重新打开",
};
const time = (at: number) => new Date(at).toLocaleString("zh-CN", { hour12: false });
type Card = {
  id: string;
  title: string;
  source: string;
  body: string;
  next: string;
  stage: number;
  open?: () => void;
  t?: Task;
  view?: () => void;
};
type Props = {
  s: Store;
  demo: boolean;
  save: (a: object, m: string) => Promise<boolean>;
  selected: string;
  choose: (id: string) => void;
  manage: (id: string, context?: string) => void;
  prompt: (id: string) => void;
  lens: (run: string, call: number) => void;
  issue: (id: number) => void;
  create: (run: string, call: number, code: string) => void;
  refresh: () => Promise<void>;
  skills: () => void;
  local: () => void;
  collect: (tab: number) => void;
};
type Draft = { note: string; test: string; control: string; link: string; version: string; who: string };
const drafts = new Map<string, Draft>();
export function Work(p: Props) {
  const { s, demo, selected, choose } = p;
  const { list: assets, notice } = useAssets(demo);
  const [data, set] = useState<{ rows: Row[]; runs: LensList["rows"] }>(),
    [error, fail] = useState(""),
    [attempt, retry] = useState(0);
  useEffect(() => {
    let live = true;
    async function load(q: object) {
      const r = await fetch("/api", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ space: demo ? "demo" : "local", ...q }),
      });
      const v = await r.json();
      if (!r.ok) throw Error(v.error || "读取失败");
      return v;
    }
    fail("");
    Promise.all([load({ skills: { op: "list" } }), load({ lens: { op: "list" } })])
      .then(([lib, lens]) => {
        if (live) set({ rows: lib.rows, runs: lens.rows });
      })
      .catch((e) => {
        if (live) fail(e.message);
      });
    return () => {
      live = false;
    };
  }, [demo, attempt]);
  const tasks = s.work ?? [],
    rows = data?.rows ?? [];
  const cards: Card[] = tasks.map((t) => ({
    id: t.id,
    t,
    title: t.title,
    source: t.run ? "Lens · 第 " + t.call + " 轮" : "提示词",
    body: t.fix,
    next: "",
    stage: stage[t.state],
  }));
  const seen = new Set(cards.map((c) => c.id));
  for (const run of data?.runs ?? [])
    for (const f of run.suggestions) {
      // Informational comparisons stay in Lens. A manually created task is always shown above.
      if (["truncated-recovered", "screen-growth", "duplicate-results"].includes(f.code)) continue;
      const id = taskId(run.id, f.call, f.code);
      if (seen.has(id)) continue;
      seen.add(id);
      cards.push({
        id,
        stage: 0,
        title: f.title,
        source: "Lens · 第 " + f.call + " 轮 · " + time(run.at),
        body: f.fix + "\n验收目标 · " + f.target,
        next: "生成处理任务",
        open: () => p.create(run.id, f.call, f.code),
        view: () => p.lens(run.id, f.call),
      });
    }
  const history = new Map(s.interventions?.map((v) => [v.id, v]));
  for (const group of clusters(s))
    for (const x of group.members) {
      const old = history.get(x.id),
        state = old?.revision === x.revision && old.count === x.count ? old.state : "todo";
      cards.push({
        id: "issue/" + x.id,
        stage: state === "retest" ? 2 : ["resolved", "dismissed"].includes(state) ? 3 : 0,
        title: group.label,
        source: "案例 #" + x.id + " · " + x.count + " 次",
        body: x.question + "\n" + (state === "todo" ? group.fix : old?.note),
        next: "打开问题诊断",
        open: () => p.issue(x.id),
      });
    }
  for (const row of rows) {
    if (!row.draft) continue;
    cards.push({
      id: "skill/" + row.key,
      title: row.name,
      source: "技能 · " + row.key,
      stage: 1,
      body: row.verified
        ? "验证已登记，请复核后决定是否提交本机 Git。"
        : "核对差异，试用候选并登记回归结果。删除候选需复核依赖。",
      next: row.verified ? "复核发布" : "审核技能候选",
      open: () => p.manage(row.key),
    });
  }
  for (const a of assets.filter((a) => a.prompt)) {
    const rev = candidate(s, a.id, assets, rows);
    if (!rev || tasks.some((t) => t.id === a.id + "/" + rev || (t.link === a.id && t.rev === rev))) continue;
    const id = a.id + "/" + rev;
    cards.push({
      id,
      stage: 1,
      title: a.prompt!.title,
      source: "提示词 · " + rev.slice(0, 10),
      body: "本地候选尚未关联审核记录。核对修改后可创建审核任务。",
      next: "创建审核任务",
      view: () => p.prompt(a.id),
      open: async () => {
        if (await p.save({ type: "work", op: "start", link: a.id, rev }, "已创建任务")) choose(id);
      },
    });
  }
  const groups = stages.map((_, i) => cards.filter((c) => c.stage === i));
  const current = cards.find((c) => c.id === selected);
  const index =
    current?.stage ?? (selected.startsWith("queue") ? Number(selected.slice(-1)) : groups.findIndex((g) => g.length));
  const i = index < 0 ? 0 : index,
    active = current ?? groups[i][0];
  return (
    <div className="work">
      <div className="workBar">
        <p>
          {demo
            ? "示例数据 · 可练习处理流程。管理本机技能和查看真实请求请切换工作区。"
            : "本地数据 · 用 Loop Lens 采集请求，用案例抽查接入本机历史。"}
        </p>
        <div className="actions">
          {demo ? (
            <button onClick={p.local}>切换到本地工作区</button>
          ) : (
            <>
              <button onClick={() => p.collect(8)}>采集本机请求</button>
              <button onClick={() => p.collect(0)}>接入本机问答</button>
              <button onClick={p.skills}>管理与录入技能</button>
            </>
          )}
          <button
            onClick={() => {
              void p.refresh();
              retry(attempt + 1);
            }}
          >
            刷新工作台
          </button>
        </div>
      </div>
      {error && <p role="alert">{error}，请刷新工作台</p>}
      {notice}
      <div className="workTabs">
        {stages.map((title, j) => (
          <button key={j} aria-pressed={j === i} onClick={() => choose("queue" + j)}>
            {title}
            <strong>{data && !notice ? groups[j].length : "…"}</strong>
          </button>
        ))}
      </div>
      <div className="workGrid">
        <aside>
          {groups[i].map((c) => (
            <button key={c.id} className="item" aria-pressed={active === c} onClick={() => choose(c.id)}>
              <small>{c.source}</small>
              <b>{c.title}</b>
            </button>
          ))}
          {!groups[i].length && <p>{data ? "暂无" + stages[i] : "正在读取…"}</p>}
        </aside>
        <section>
          {active ? (
            <>
              <small>
                {active.source}　/　{stages[i]}
              </small>
              <h2>{active.title}</h2>
              {active.t ? (
                <TaskView
                  runs={data?.runs}
                  key={active.id}
                  {...p}
                  task={active.t}
                  assets={assets}
                  rows={rows}
                  loaded={!!data && !notice}
                />
              ) : (
                <>
                  <p>{active.body}</p>
                  <div className="actions">
                    {active.view && (
                      <button
                        onClick={() => {
                          choose(active.id);
                          active.view!();
                        }}
                      >
                        查看原始证据
                      </button>
                    )}
                    <button
                      className="primary"
                      onClick={() => {
                        choose(active.id);
                        active.open?.();
                      }}
                    >
                      {active.next}
                    </button>
                  </div>
                </>
              )}
            </>
          ) : (
            <>
              <h2>{data ? "当前队列已清空" : "正在汇总"}</h2>
              <p>
                点「采集本机请求」进入 Loop Lens，开启统计或深度采集。回到 LOOP
                新开话题，完成一次对话后返回并刷新工作台。只想看历史问答时点「接入本机问答」。
              </p>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
function TaskView(p: Props & { runs?: LensList["rows"]; task: Task; assets: Asset[]; rows: Row[]; loaded: boolean }) {
  const { task: t, s, assets, rows, demo } = p;
  const run = p.runs?.find((r) => r.id === t.run);
  const key = (demo ? "demo" : "local") + t.id;
  const [d, set] = useState<Draft>(
    () =>
      drafts.get(key) ?? {
        note: "",
        test: "",
        control: "",
        link: t.link,
        version: t.link === "code" ? t.rev || "" : "",
        who: localStorage.getItem("reviewer") || "",
      },
  );
  function update(patch: Partial<Draft>) {
    const next = { ...d, ...patch };
    drafts.set(key, next);
    set(next);
  }
  const open = t.state === "open",
    closed = t.state === "closed",
    test = t.state === "test";
  const link = open ? d.link : t.link;
  const rev = open ? (link === "code" ? d.version.trim() : candidate(s, link, assets, rows)) : t.rev;
  const stale = p.loaded && !closed && !open && !validRevision(s, t, assets, rows);
  const log = t.events.slice().reverse(),
    context = [t.title, t.fix, t.target, ...log.slice(0, 3).map((v) => v.note), d.note].join("\n");
  const skill = rows.find((r) => r.key === link);
  const prompt = assets.find((a) => a.id === link && a.prompt);
  const jump = () => (skill ? p.manage(link, context) : p.prompt(link));
  const [feedback, msg] = useState("");
  const button = (op: string, primary = false) => (
    <button
      className={primary ? "primary" : ""}
      disabled={
        !d.who.trim() ||
        !d.note.trim() ||
        (op === "submit" && !rev) ||
        (["pass", "approve"].includes(op) && (!p.loaded || stale)) ||
        (op === "pass" && (!d.test.trim() || !d.control.trim()))
      }
      onClick={async () => {
        if (await p.save({ ...d, link, type: "work", id: t.id, op, rev }, actions[op] + " · 已记录")) {
          update({ note: "", test: "", control: "" });
          p.choose(t.id);
        }
      }}
    >
      {actions[op]}
    </button>
  );
  return (
    <>
      <p>{t.fix}</p>
      <p>验收目标 · {t.target}</p>
      {t.run && (
        <p className="workCue">
          {!p.runs
            ? "正在核对原始记录…"
            : run
              ? time(run.at) + " · " + (run.question || run.method) + " · " + run.id
              : "原始请求已过期或已清除。处理记录仍保留，可重新采集后复测。"}
        </p>
      )}
      <div className="actions">
        {t.run && run && <button onClick={() => p.lens(t.run, t.call)}>查看第 {t.call} 轮请求</button>}
        <button
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(context);
              msg("已复制处理摘要");
            } catch {
              msg("请手动复制处理记录");
            }
          }}
        >
          复制讨论摘要
        </button>
        <small>{feedback}</small>
      </div>
      {open && (
        <p className="subtle">
          先核对证据。选中修改位置，保存候选后返回这里填写经办人和处理说明。仅讨论或排除误报可直接记录。
        </p>
      )}
      {t.state === "review" && (
        <p className="workCue">核对下方版本和处理记录，填写审核意见。审核通过后仍需复测，不会自动发布。</p>
      )}
      {open ? (
        <>
          <label>
            修改位置
            <select aria-label="修改位置" value={link} onChange={(e) => update({ link: e.target.value })}>
              <option value="">请选择技能、提示词或代码</option>
              {t.links.map((id) => (
                <option key={id} value={id}>
                  请求关联 · {id}
                </option>
              ))}
              <option value="code">代码或配置 · 手动登记版本</option>
              <optgroup label="内置技能">
                {rows
                  .filter((r) => !t.links.includes(r.key))
                  .map((r) => (
                    <option key={r.key} value={r.key}>
                      {r.name} · {r.key}
                    </option>
                  ))}
              </optgroup>
              <optgroup label="系统提示词">
                {assets
                  .filter((a) => a.prompt && !t.links.includes(a.id))
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.prompt!.title} · {a.id}
                    </option>
                  ))}
              </optgroup>
            </select>
          </label>
          {link === "code" && (
            <label>
              代码或配置版本
              <input
                value={d.version}
                placeholder="提交号或可复查的版本标识"
                onChange={(e) => update({ version: e.target.value })}
              />
            </label>
          )}
        </>
      ) : (
        <p>
          审核范围 · {link || "未修改"}　{rev?.slice(0, 12)}
        </p>
      )}
      {(skill || prompt) && (
        <div className="actions">
          <button onClick={jump}>{skill ? (demo ? "查看技能" : "查看技能与讨论") : "查看提示词与候选"}</button>
          <small>
            {open &&
              (!rev
                ? skill && demo
                  ? "示例技能只读，请切换本地工作区或选择提示词"
                  : "请先保存候选，再返回提交审核"
                : "候选 " + rev.slice(0, 10))}
          </small>
        </div>
      )}
      {stale && <p className="warn">版本已变化或已放弃，请退回修改后重新审核。</p>}
      {test && (
        <>
          <p>在测试环境实际应用该版本，重跑原问题和对照用例后登记。此处只保存记录，不会自动上线。</p>
          <label>
            原场景结果
            <input value={d.test} onChange={(e) => update({ test: e.target.value })} />
          </label>
          <label>
            对照场景结果
            <input value={d.control} onChange={(e) => update({ control: e.target.value })} />
          </label>
        </>
      )}
      <div className="workForm">
        <label>
          经办人
          <input value={d.who} maxLength={80} onChange={(e) => update({ who: e.target.value })} />
        </label>
        <label>
          处理说明
          <input
            value={d.note}
            maxLength={1500}
            placeholder={closed ? "重新打开的原因" : "填写讨论、改动或结论，避免录入敏感信息"}
            onChange={(e) => update({ note: e.target.value })}
          />
        </label>
      </div>
      <div className="actions">
        {closed ? (
          button("reopen")
        ) : (
          <>
            {" "}
            {open ? button("submit", true) : test ? button("pass", true) : button("approve", true)}
            {button("note")}
            {open ? button("dismiss") : button(test && !stale ? "fail" : "return")}
          </>
        )}
      </div>
      <h3>处理记录 · {log.length}</h3>
      {log.map((e, i) => (
        <div className="workLog" key={i}>
          <small>
            {time(e.at)} · {e.who} · {actions[e.op] || "创建"}　{e.link} {e.rev?.slice(0, 12)}
          </small>
          <p>
            {[e.note, e.test && "原场景 · " + e.test, e.control && "对照 · " + e.control].filter(Boolean).join("\n")}
          </p>
        </div>
      ))}
    </>
  );
}
