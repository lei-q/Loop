import { useEffect, useState } from "react";
import type { LensList } from "./lens-api";
import type { PhoneStep, historySteps } from "./phone-commands";

type Request = <T>(command: unknown) => Promise<T>;
type History = ReturnType<typeof historySteps>;
const names: Record<string, string> = {
  tap: "点击",
  tap_at: "坐标点击",
  back: "返回",
  input: "输入",
  clear_input: "清空输入框",
  launch: "启动应用",
  key: "按键",
  swipe: "滑动",
  drag: "拖动",
  home: "回到桌面",
  wait: "等待",
  force_stop: "停止应用",
  long_press: "长按",
  text: "输入",
  phone_task: "派发手机任务",
  phone_screen: "查看手机画面",
  phone_push_media: "传送素材",
  run_skill: "调用技能",
  run_sma: "调用 SMA",
  sma: "运行 SMA",
  fail: "报告失败",
  help: "请求协助",
  search: "搜索",
  note: "记录",
};
const states: Record<string, string> = {
  allow: "允许",
  block: "拦截",
  draft: "待确认",
  ok: "成功",
  fail: "失败",
  skip: "已跳过",
  blocked: "已拦截",
  returned: "工具已返回",
  failed: "工具失败",
  pending: "等待中",
  queued: "已排队",
  asking: "等待确认",
};
const label = (s: PhoneStep) => names[s.name.replace(/^act\./, "")] || s.name;
const state = (s: string) => states[s] || s;
const issue = (s: PhoneStep) =>
  ["fail", "failed", "blocked", "失败", "已拦截", "待确认", "asking", "未见执行回执", "未见工具回执"].includes(
    s.status,
  ) || s.guard === "block";
const time = (at: number) =>
  new Date(at).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
function describe(s: PhoneStep) {
  const p = s.params;
  if (!p) return "";
  if (p.x != null && p.y != null) return "(" + p.x + ", " + p.y + ")";
  if (p.x1 != null && p.x2 != null) return "(" + p.x1 + ", " + p.y1 + ") → (" + p.x2 + ", " + p.y2 + ")";
  if (p.bounds) return "范围 " + String(p.bounds);
  return String(
    p.script ??
      p.skillId ??
      p.skill_id ??
      p.skill ??
      p.direction ??
      p.dir ??
      p.package ??
      p.resource_id ??
      (p.node != null ? "控件 " + p.node : ""),
  );
}

export function PhonePanel({
  list,
  api,
  active,
  initial,
  view,
  refresh,
  busy,
}: {
  list: LensList;
  api: Request;
  active: boolean;
  initial?: string;
  view: (run: string, call: number) => void;
  refresh: () => void;
  busy: boolean;
}) {
  const [history, showHistory] = useState(false),
    [model, showModel] = useState(false);
  const [tasks, assign] = useState<History["tasks"]>([]);
  const [selected, pick] = useState(""),
    [prev, past] = useState("");
  const [q, search] = useState(""),
    [filter, find] = useState(""),
    [only, limit] = useState(false);
  const [error, fail] = useState(""),
    [tick, retry] = useState(0),
    [waiting, wait] = useState(false);
  const [data, set] = useState<{ key: string; steps: PhoneStep[]; linked?: number }>();
  const lens = list.rows
    .filter((r) => r.phone > 0)
    .map((r) => ({
      id: r.id,
      at: r.at,
      title: r.question || (r.method === "skill_step" ? "技能决策" : r.roleNames.join("、") || r.method),
      total: r.phone,
      phoneNames: r.phoneNames,
      method: r.method,
    }));
  const rows = (history ? tasks : lens.filter((r) => model === (r.method === "skill_step"))).filter((r) =>
    [r.title, ...r.phoneNames, ...r.phoneNames.map((k) => names[k.replace(/^act\./, "")])]
      .join(" ")
      .toLowerCase()
      .includes(q.trim().toLowerCase()),
  );
  const id = rows.find((r) => r.id === (history ? prev : selected))?.id ?? rows[0]?.id;
  const key = (history ? "steps:" : "lens:") + id;
  const choose = (id: string) => {
    (history ? past : pick)(id);
    find("");
    limit(false);
  };
  useEffect(() => {
    if (active && initial) {
      showHistory(false);
      showModel(lens.find((r) => r.id === initial)?.method === "skill_step");
      search("");
      pick(initial);
      find("");
      limit(false);
    }
  }, [active, initial]);
  useEffect(() => {
    if (!active) return;
    let live = true;
    fail("");
    if (!history && !id) {
      wait(false);
      return;
    }
    wait(true);
    api<{ steps: PhoneStep[]; linked?: number; tasks?: History["tasks"] }>(
      history ? { op: "steps", id } : { op: "phone", id },
    )
      .then((d) => {
        if (live) {
          if (d.tasks) assign(d.tasks);
          set({ ...d, key });
        }
      })
      .catch((e) => {
        if (live) {
          set(undefined);
          fail(e.message);
        }
      })
      .finally(() => {
        if (live) wait(false);
      });
    return () => {
      live = false;
    };
  }, [key, active, tick, list]);
  const steps = data?.key === key ? data.steps : [];
  const alerts = steps.filter(issue).length;
  const shown = steps
    .map((s, i) => ({ s, n: s.seq ?? i + 1 }))
    .filter(
      ({ s }) =>
        (!only || issue(s)) &&
        [s.name, label(s), state(s.status), s.reason, JSON.stringify(s.params)]
          .join(" ")
          .toLowerCase()
          .includes(filter.trim().toLowerCase()),
    );
  const selectedRow = rows.find((r) => r.id === id);
  function source(db: boolean, suggestions = false) {
    showModel(suggestions);
    showHistory(db);
    search("");
    find("");
    limit(false);
    retry(tick + 1);
  }
  function reload() {
    if (history) {
      if (error) {
        assign([]);
        past("");
      }
      retry(tick + 1);
    } else refresh();
  }
  return (
    <div className="ph">
      <div className="filters">
        <button aria-pressed={!history && !model} onClick={() => source(false)}>
          对话与手机引擎 · {lens.filter((r) => r.method !== "skill_step").length}
        </button>
        <button aria-pressed={history} onClick={() => source(true)}>
          本机任务步骤
        </button>
        {lens.some((r) => r.method === "skill_step") && (
          <button aria-pressed={model} onClick={() => source(false, true)}>
            技能模型建议 · {lens.filter((r) => r.method === "skill_step").length}
          </button>
        )}
        <button className="link" disabled={busy || waiting} onClick={reload}>
          刷新命令
        </button>
        <small>
          {history
            ? "只读本机任务库，最近 100 个有步骤的任务。"
            : model
              ? "只显示模型输出。请在本机任务步骤核实执行结果。"
              : "按任务编号串联，工具返回后仍需核对手机回执。"}
        </small>
      </div>
      {error && (
        <p role="alert" className="red">
          {error}
          <button onClick={reload}>重试</button>
        </p>
      )}
      <div className="layout">
        <aside>
          <div className="search">
            <input
              aria-label="查找手机任务"
              value={q}
              type="search"
              placeholder="搜索任务、技能或命令名"
              onChange={(e) => search(e.target.value)}
            />
          </div>
          <div className="scroll">
            {rows.map((r) => (
              <button className="item" key={r.id} aria-pressed={r.id === id} onClick={() => choose(r.id)}>
                <div>
                  {time(r.at)}
                  <em>{"method" in r ? r.method : "本机"}</em>
                </div>
                <p>{r.title}</p>
                <small>
                  {r.total} {history ? "步" : model ? "条建议" : "条提议或动作"}
                  {r.phoneNames.length > 0 &&
                    " · " +
                      r.phoneNames
                        .slice(0, 3)
                        .map((k) => names[k.replace(/^act\./, "")] || k)
                        .join("、")}
                  {"failed" in r && r.failed > 0 && <span className="red"> · {r.failed} 步失败</span>}
                </small>
              </button>
            ))}
          </div>
        </aside>
        <section>
          {waiting && <small role="status">正在读取命令…</small>}
          {!id &&
            !waiting &&
            !error &&
            (q ? (
              <button onClick={() => search("")}>没有匹配任务，清除搜索</button>
            ) : history ? (
              <p>本机任务库暂无步骤。可切换到「对话与手机引擎」查看已采集的任务。</p>
            ) : (
              <p>暂无手机命令。在「本机诊断」开启采集后执行任务，也可直接查看「本机任务步骤」。</p>
            ))}
          {id && selectedRow && (
            <>
              <h2>{selectedRow.title}</h2>
              <div className="row">
                <b>
                  {history
                    ? selectedRow.total + " 步"
                    : model
                      ? steps.length + " 条建议"
                      : steps.filter((s) => s.kind === "工具提议").length +
                        " 条工具提议 · " +
                        steps.filter((s) => s.kind === "引擎动作").length +
                        " 个引擎动作"}
                </b>
                {(data?.linked ?? 0) > 1 && !history && <small>含 {data?.linked} 条关联记录</small>}
                {history && selectedRow.total > 1000 && <small>仅显示前 1000 步</small>}
              </div>
              <div className="row ph-controls">
                <input
                  aria-label="搜索手机命令"
                  type="search"
                  value={filter}
                  placeholder="搜索点击、swipe、SMA 或坐标"
                  onChange={(e) => find(e.target.value)}
                />
                <button aria-pressed={only} onClick={() => limit(!only)}>
                  只看异常 · {alerts}
                </button>
              </div>
              <small>按时间排列。未记录的参数无法补回，输入内容已隐藏。查看记录不会操作手机。</small>
              {!waiting && !error && !shown.length && (
                <p>
                  当前筛选没有命令。
                  <button
                    onClick={() => {
                      limit(false);
                      find("");
                    }}
                  >
                    清除筛选
                  </button>
                </p>
              )}
              <div className="ph-steps" key={key + only + filter}>
                {shown.map(({ s, n }) => (
                  <details className="ph-step" key={n}>
                    <summary>
                      <span>
                        #{n}　{time(s.at).split(" ").pop()}
                      </span>
                      <b>
                        {label(s)} {label(s) !== s.name && <code>{s.name}</code>} <small>{describe(s)}</small>
                      </b>
                      <strong className={issue(s) ? "warn" : s.status === "成功" || s.status === "ok" ? "mint" : ""}>
                        {state(s.status)}
                      </strong>
                    </summary>
                    <div className="ph-meta">
                      <span>
                        {s.kind} {s.source}
                      </span>
                      {s.guard && <span>权限检查 · {state(s.guard)}</span>}
                      {s.ms != null && <span>{s.ms} ms</span>}
                      {s.changed != null && <span>{s.changed ? "画面有变化" : "未检测到画面变化"}</span>}
                      {s.run && s.call && (
                        <button onClick={() => view(s.run!, s.call!)}>
                          {s.exact ? "查看模型请求" : "查看动作前的请求"} · 第 {s.call} 次
                        </button>
                      )}
                    </div>
                    {s.reason && <p className="warn">{s.reason}</p>}
                    {s.params ? <pre>{JSON.stringify(s.params, null, 2)}</pre> : <small>没有可展示的参数</small>}
                  </details>
                ))}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}

export function ToolStats({
  list,
  open,
}: {
  list: LensList;
  open: (id: string, name: string, failedCall?: number) => void;
}) {
  const [q, search] = useState("");
  const table = new Map<
    string,
    {
      seen: number;
      called: number;
      id: string;
      latest?: string;
      issues: number;
      failure?: { run: string; call: number };
    }
  >();
  for (const r of list.rows) {
    for (const name of new Set([...r.tools, ...r.invoked])) {
      const item = table.get(name) ?? { seen: 0, called: 0, issues: 0, id: r.id };
      const calls = r.invoked.filter((v) => v === name).length;
      if (calls && !item.latest) item.latest = r.id;
      const issues = r.toolErrors.filter((t) => t.name === name);
      item.issues += issues.length;
      if (!item.failure && issues.length) item.failure = { run: r.id, call: issues[issues.length - 1].call };
      item.seen += r.tools.filter((v) => v === name).length;
      item.called += calls;
      table.set(name, item);
    }
  }
  if (!table.size) return null;
  const rows = [...table]
    .filter(([k]) => k.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => b[1].called - a[1].called || b[1].seen - a[1].seen);
  return (
    <details className="ph-tools">
      <summary>工具使用 · {table.size} 个工具　查看提供次数与调用提议</summary>
      <div className="row ph-controls">
        <input
          aria-label="搜索工具统计"
          type="search"
          value={q}
          placeholder="按工具名搜索"
          onChange={(e) => search(e.target.value)}
        />
        <small>点击工具查看最近提议或提供记录。点击异常定位到失败或拦截的请求。</small>
      </div>
      <div className="ph-steps">
        {rows.map(([name, t]) => (
          <div className="ph-tool-row" key={name}>
            <button onClick={() => open(t.latest ?? t.id, name)}>
              <code>{name}</code>
              <span>提供 {t.seen} 次</span>
              <b>提议 {t.called} 次 →</b>
            </button>
            {t.failure ? (
              <button className="warn" onClick={() => open(t.failure!.run, name, t.failure!.call)}>
                异常 {t.issues} 次 →
              </button>
            ) : (
              <small>未见异常</small>
            )}
          </div>
        ))}
        {!rows.length && <p>未找到工具</p>}
      </div>
    </details>
  );
}
