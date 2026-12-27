import { useEffect, useState, useRef } from "react";
import {
  groups,
  phases,
  type Mark,
  type TraceEvent as Ev,
  type TraceResponse as Data,
} from "../../../shared/live-trace";
const clock = (at: number) => new Date(at).toLocaleTimeString("zh-CN", { hour12: false });
const short = (at: number) =>
  new Date(at).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
const verdicts = {
  match: "选择正确",
  miss: "应选未选",
  wrong: "选择错误",
  execution: "选对但执行失败",
  unknown: "待核实",
};
const titles: Record<string, string> = {
  chat: "主对话",
  wake: "任务回报",
  skills: "对话技能",
  context: "运行背景",
  input: "用户输入",
  usage: "回答与用量",
  plan: "当前计划",
  summary: "话题摘要",
  initial_tools: "初始可用工具",
  overflow: "队列已满",
};
const title = (e: Ev) =>
  e.kind === "catalog"
    ? (e.catalog?.length ?? 0) + " 个候选技能"
    : (["context", "turn", "model", "gap"].includes(e.kind) && Object.hasOwn(titles, e.name)
        ? titles[e.name]
        : e.name) + (e.target && e.kind === "tool" ? " · " + e.target : "");
const isSkill = (e: Ev) => ["selected", "skill", "flow", "script", "file"].includes(e.kind);
const key = (e: Ev) => e.span + "-" + e.order;
const unique = (a: string[]) => Array.from(new Set(a));
function reason(e: Ev) {
  switch (e.kind) {
    case "turn":
      return e.state === "start"
        ? "主 Agent 已开始处理，等待模型和工具事件。"
        : "本轮对话已结束。委派任务可能仍在运行，需单独核对。";
    case "context":
      return e.name === "initial_tools"
        ? "模型本轮最初可请求的工具，后续可补载。实际调用见工具事件。"
        : "本轮已装配该上下文。";
    case "catalog":
      return "已提供候选目录。是否读取需核对技能加载记录。";
    case "selected":
      return "本轮手选技能的说明已加入提示词。";
    case "policy":
      return e.target === "current"
        ? "当前消息命中该模块的加载条件。"
        : e.target === "recent"
          ? "续接话题时，近期消息命中该模块的加载条件。"
          : e.target === "route"
            ? "数据查询规则选中了这一条提示。"
            : e.source === "expanded"
              ? "运行中补载的提示词片段。"
              : "初始提示词中的规则片段。";
    case "skill":
      return e.state === "loaded"
        ? "use_skill 返回了说明。是否按说明执行需结合后续工具和结果判断。"
        : "未确认成功读取技能说明。";
    case "file":
      return "通过 skill_file 请求技能附带资料。";
    case "tool":
      return e.state === "failed"
        ? "本次工具请求未成功，请检查该调用的回执和授权。"
        : e.name === "computer_task"
          ? "请求交给 Codex。最终结果见下级任务。"
          : e.name === "phone_task"
            ? "请求手机执行。以手机回执核对最终结果。"
            : e.state === "start"
              ? "运行时开始处理该工具请求。"
              : "工具已返回，异步任务仍需核对后续回执。";
    case "memory":
      return e.state === "loaded"
        ? "记忆已提供，编号只在本轮有效。是否采纳需核对后续结果。"
        : e.hits == null
          ? "记录了记忆操作，无法据此确认模型采用了哪些记忆。"
          : "检索命中 " + e.hits + " 条记忆，可在后续节点核对类别和编号。";
    case "plugin":
      return "依据 Codex 调用插件时产生的执行事件。";
    case "pc":
    case "phone":
      return "通过工具返回的任务编号关联，来自实际执行回执。";
    case "model":
      return e.name === "usage" ? "用量按本轮模型报告统计，无法分摊给单个技能。" : "开始模型请求。";
    default:
      return "根据运行时记录展示，未记录额外选择理由。";
  }
}
function Trail({
  manage,
  v,
  busy,
  act,
  answer,
}: {
  manage: (id: string, context: string, device: string) => void;
  v: Data;
  busy: string;
  act: (op: string, extra?: object) => void;
  answer: string;
}) {
  const run = v.runs.find((r) => r.run === v.run)!;
  const device = v.devices.find((x) => x.id === v.id)!;
  const [cursor, seek] = useState<number | null>(null),
    [playing, play] = useState(false),
    [pin, pick] = useState(""),
    [filter, setFilter] = useState(""),
    [only, skillsOnly] = useState(false);
  const [mark, edit] = useState<Mark>(run.mark ?? { expected: "", verdict: "unknown", note: "" });
  const total = v.events.length,
    limit = Math.min(cursor ?? total, total),
    rows = v.events.slice(0, limit);
  const latest = rows.at(-1)!;
  const catalog = unique(rows.filter((e) => e.kind === "catalog").flatMap((x) => x.catalog ?? [])),
    loaded = unique(rows.filter((x) => isSkill(x) && x.state === "loaded").map((x) => x.name));
  const tools = rows.filter((x) => x.kind === "tool" && x.state === "start");
  const failure = rows.filter((x) => x.state === "failed"),
    usage = rows.findLast((x) => x.input != null);
  const flat = rows.filter(
    (e) =>
      (!only || isSkill(e) || e.kind === "catalog" || e.kind === "tool") &&
      (!filter ||
        [e.name, groups[e.kind], e.target, ...(e.catalog ?? [])]
          .join(" ")
          .toLowerCase()
          .includes(filter.trim().toLowerCase())),
  );
  const chosen = flat.find((e) => key(e) === pin) ?? flat.at(-1);
  const lastBySpan = new Map(rows.map((e) => [e.span, e]));
  const pending = [...lastBySpan.values()].filter((e) => e.state === "start");
  const focus = pending.at(-1);
  const active = !!device.capture && device.online && run.current;
  const state = focus
    ? active
      ? "执行中"
      : "未见结束回执"
    : failure.length
      ? "存在失败"
      : lastBySpan.get("root")?.state === "done"
        ? "本轮已返回"
        : "核对回执";
  const elapsed = (active && focus && cursor === null ? Math.max(v.now, latest.at) : latest.at) - run.at;
  const later = chosen
    ? unique(
        rows
          .slice(rows.indexOf(chosen) + 1)
          .filter((e) => e.kind === "tool" && e.state === "start")
          .map((e) => e.name),
      )
    : [];
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!pin && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [limit, pin, filter, only]);
  useEffect(() => {
    if (!playing) return;
    if (limit >= total) {
      play(false);
      return;
    }
    const timer = setTimeout(() => seek(limit + 1), 600);
    return () => clearTimeout(timer);
  }, [playing, limit, total]);
  function jump(pos: number | null) {
    play(false);
    pick("");
    seek(pos);
  }
  const expected = mark.expected.trim();
  const verdict = loaded.includes(expected)
    ? "已加载"
    : catalog.includes(expected)
      ? "在目录，未见加载"
      : rows.some((x) => x.kind === "catalog")
        ? "当前记录未见候选"
        : "目录未知";
  return (
    <div className="lt-work">
      <section className="rd-card">
        <div className="rd-bar">
          <strong>
            任务 {v.run.slice(0, 7)} · {state}
          </strong>
          <small>
            {short(run.at)} · v{run.version}
          </small>
        </div>
        <div className="lt-stats">
          {[
            ["记录跨度", (Math.max(0, elapsed) / 1000).toFixed(1) + " 秒"],
            ["技能加载", loaded.length + " 个"],
            ["工具请求", tools.length + " 次"],
            ["失败事件", failure.length + " 条"],
            ["Token", usage ? String(usage.input! + (usage.output ?? 0)) : "—"],
          ].map(([k, x]) => (
            <div key={k}>
              <small>{k}</small>
              <strong>{x}</strong>
            </div>
          ))}
        </div>
        <div className="lt-now">
          <b>
            {cursor === null ? "最近事件" : "正在回放"} · {groups[latest.kind]} / {title(latest)}
          </b>
          <p>{reason(latest)}</p>
          <small>
            执行摘要 · {loaded.length ? "已加载 " + loaded.join("、") + " · " : ""}
            {unique(tools.map((t) => t.name)).join(" → ") || "暂未见工具请求"}
            {failure.length ? " · 最近失败 " + title(failure.at(-1)!) : ""}
          </small>
          {focus && focus !== latest && <small>待回执 · {title(focus)}</small>}
        </div>
        {(v.clipped ||
          rows.some((x) => x.partial || x.kind === "gap") ||
          !rows.some((x) => x.span === "root" && x.state === "start")) && (
          <p className="bad">记录不完整，缺少事件不能证明未调用。</p>
        )}
        <div className="lt-play">
          <button
            onClick={() => {
              if (playing) {
                play(false);
                return;
              }
              pick("");
              if (limit >= total) seek(1);
              play(true);
            }}
          >
            {playing ? "暂停" : "回放"}
          </button>
          <input
            aria-label="回放到第几条"
            type="range"
            min={1}
            max={total}
            value={limit}
            onChange={(e) => jump(+e.target.value)}
          />
          <small>
            {limit} / {total}
          </small>
          <button disabled={cursor === null} onClick={() => jump(null)}>
            回到最新
          </button>
        </div>
        <div className="rd-flow lt-find">
          <input
            placeholder="筛选技能或工具"
            value={filter}
            onChange={(e) => {
              pick("");
              setFilter(e.target.value);
            }}
          />
          <button
            aria-pressed={only}
            onClick={() => {
              pick("");
              skillsOnly(!only);
            }}
          >
            仅技能与工具
          </button>
          {pin && <button onClick={() => pick("")}>跟随最新</button>}
        </div>
        <div className="lt-list" ref={scroll}>
          {!flat.length && (
            <p>
              没有匹配的事件。
              <button
                onClick={() => {
                  setFilter("");
                  skillsOnly(false);
                }}
              >
                清除筛选
              </button>
            </p>
          )}
          {flat.map((e) => {
            const parent = e.parent && lastBySpan.get(e.parent);
            const depth = !e.parent ? 0 : e.parent === "root" ? 1 : parent && parent.parent === "root" ? 2 : 3;
            return (
              <button
                key={key(e)}
                className={"lt-event depth" + depth}
                aria-pressed={chosen === e}
                onClick={() => pick(key(e))}
              >
                <code>{clock(e.at)}</code>
                <span>
                  <small>{groups[e.kind]}</small> {title(e)}
                </span>
                <small className={e.state === "failed" ? "bad" : e.state === "loaded" ? "rd-mint" : ""}>
                  {e.state === "start" ? "开始" : phases[e.state]}
                </small>
                <small>{e.ms != null ? e.ms + " ms" : "—"}</small>
              </button>
            );
          })}
        </div>
      </section>
      <aside>
        {chosen && (
          <div className="rd-card">
            <div className="rd-bar">
              <b>
                {groups[chosen.kind]} · {title(chosen)}
              </b>
              <small>{clock(chosen.at)}</small>
            </div>
            <p>{reason(chosen)}</p>
            {["skill", "selected", "file"].includes(chosen.kind) &&
              !chosen.name.includes(":") &&
              chosen.name !== "unknown" && (
                <button
                  onClick={() => {
                    sessionStorage.setItem("lt." + v.id, v.run);
                    manage(chosen.name, "实时追踪 · " + chosen.name + " · " + phases[chosen.state], v.id);
                  }}
                >
                  阅读与维护技能
                </button>
              )}
            <small>
              节点 {chosen.span} {chosen.parent && " ← " + chosen.parent} ·{" "}
              {chosen.state === "start" ? "开始" : phases[chosen.state]}
              {chosen.ms != null ? " · " + chosen.ms + " ms" : ""}
            </small>
            {chosen.parent && lastBySpan.has(chosen.parent) && (
              <button
                onClick={() => {
                  setFilter("");
                  skillsOnly(false);
                  pick(key(lastBySpan.get(chosen.parent!)!));
                }}
              >
                查看上级 · {title(lastBySpan.get(chosen.parent)!)}
              </button>
            )}
            {(chosen.rev || chosen.source || chosen.chars != null) && (
              <small>
                来源 {chosen.source ?? "未知"} ·{" "}
                {["memory", "context"].includes(chosen.kind) ? "本轮编号" : "版本"} {chosen.rev ?? "未知"} ·{" "}
                {chosen.chars ?? "—"} 字符
              </small>
            )}
            {chosen.input != null && (
              <small>
                输入 {chosen.input} · 输出 {chosen.output ?? "—"} Token
              </small>
            )}
            {chosen.preview && <p className="lt-now">脱敏片段 · {chosen.preview}</p>}
            {chosen.kind !== "catalog" && chosen.catalog && (
              <p>
                {isSkill(chosen) ? "技能声明工具" : "可用工具"} · {chosen.catalog.join("、") || "无"}
              </p>
            )}
            {isSkill(chosen) && (
              <p>
                后续工具（按时间）
                <br />
                {later.join("、") || "未见调用"}
              </p>
            )}
          </div>
        )}
        <div className="rd-card">
          <div className="rd-bar">
            <b>技能校准</b>
            <small>{run.mark ? "已标注" : "未标注"}</small>
          </div>
          <p>已加载 · {loaded.join("、") || "未见记录"}</p>
          <details open={chosen?.kind === "catalog" || undefined}>
            <summary>候选目录 · {catalog.length} 个</summary>
            {catalog.map((x) => (
              <button className="lt-chip" key={x} onClick={() => edit({ ...mark, expected: x })}>
                {x}
              </button>
            ))}
          </details>
          <label>
            预期 Skill
            <input
              placeholder="输入技能 ID 或点击上方候选"
              maxLength={120}
              value={mark.expected}
              onChange={(e) => edit({ ...mark, expected: e.target.value })}
            />
          </label>
          {expected && <small>{verdict} · 按当前回放进度</small>}
          <select
            aria-label="校准判断"
            value={mark.verdict}
            onChange={(e) => edit({ ...mark, verdict: e.target.value as Mark["verdict"] })}
          >
            {Object.entries(verdicts).map(([id, label]) => (
              <option value={id} key={id}>
                {label}
              </option>
            ))}
          </select>
          <textarea
            aria-label="校准备注"
            placeholder="证据或预期行为，仅存本机"
            maxLength={500}
            rows={2}
            value={mark.note}
            onChange={(e) => edit({ ...mark, note: e.target.value })}
          />
          <button className="primary" disabled={!!busy} onClick={() => act("mark", { mark })}>
            保存校准标注
          </button>
          <button
            disabled={!!busy || !device.ai || device.expires <= v.now}
            onClick={() => {
              if (
                confirm(
                  "提交这条任务最新最多 150 条已展示的执行事件和相关源码给 Codex 模型服务？不含脱敏片段和标注，回放进度与筛选不影响范围。",
                )
              )
                act("analyze");
            }}
          >
            {busy === "analyze" ? "正在分析…" : "交给 Codex 分析"}
          </button>
          {!device.ai && <small>未授权 Codex 分析</small>}
          {answer && <p>{answer}</p>}
        </div>
      </aside>
    </div>
  );
}
export function LivePanel({
  manage,
  initial,
  demo,
  open,
  pair,
}: {
  manage: (id: string, context: string, device: string) => void;
  initial: string;
  demo: boolean;
  open: () => void;
  pair: (id: string) => void;
}) {
  const [v, show] = useState<Data>(),
    [busy, setBusy] = useState(""),
    [error, fail] = useState(""),
    [notice, say] = useState(""),
    [answer, result] = useState("");
  const selected = useRef({ id: initial, run: initial ? (sessionStorage.getItem("lt." + initial) ?? "") : "" }),
    seq = useRef(0),
    lock = useRef(false);
  async function act(op: string, extra: object = {}) {
    if (lock.current) return;
    if (op !== "state" && (v?.id !== selected.current.id || v?.run !== selected.current.run)) return;
    if (op !== "state") {
      lock.current = true;
      setBusy(op);
      say("");
    }
    const n = ++seq.current;
    try {
      const r = await fetch("/api", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ space: "local", tracing: { op, ...selected.current, ...extra } }),
      });
      const data = await r.json();
      if (n !== seq.current) return;
      if (!r.ok) throw Error(data.error ?? "读取失败");
      if (op === "start") result("");
      if (!data.id && selected.current.id) {
        selected.current = { id: "", run: "" };
        say("上次选择的设备已移除，请重新选择");
      } else if (data.id) {
        selected.current.id = data.id;
        if (data.run) {
          selected.current.run = data.run;
          sessionStorage.setItem("lt." + data.id, data.run);
        } else if (selected.current.run) {
          selected.current.run = "";
          say("任务已不在最近记录中");
        }
      }
      if (op === "mark") say("已保存到本机，仅用于校准");
      if (op === "analyze") result(data.analysis);
      fail("");
      show(data);
    } catch (e) {
      if (n === seq.current) fail((e as Error).message);
    } finally {
      if (op !== "state") {
        lock.current = false;
        setBusy("");
      }
    }
  }
  const latest = useRef(act);
  latest.current = act;
  useEffect(() => {
    if (demo) return;
    void latest.current("state");
    const id = setInterval(() => {
      if (!document.hidden) void latest.current("state");
    }, 1200);
    return () => clearInterval(id);
  }, [demo]);
  function select(id: string, run = "") {
    if (lock.current) return;
    selected.current = { id, run };
    result("");
    say("");
    void act("state");
  }
  if (demo)
    return (
      <div className="rd-card">
        <b>实时追踪仅在本地工作区开放</b>
        <button onClick={open}>切换到本地工作区</button>
      </div>
    );
  const d = v?.devices.find((x) => x.id === v.id);
  return (
    <div className="rd lt">
      {error && (
        <div role="alert" className="rd-flow bad">
          {error}
          <button onClick={() => act("state")}>重试</button>
        </div>
      )}
      {notice && (
        <p role="status" className="rd-mint">
          {notice}
        </p>
      )}
      {!v && !error && <p>正在读取设备…</p>}
      {v && (
        <div className="rd-card rd-bar lt-bar">
          <div className="rd-flow">
            {v.devices.length > 0 && (
              <select
                disabled={!!busy}
                aria-label="追踪设备"
                value={v.id}
                onChange={(e) => select(e.target.value)}
              >
                {v.devices.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.alias} · {x.os} · {x.online ? "在线" : "离线"}
                  </option>
                ))}
              </select>
            )}
            {!d ? (
              <p>请先配对同事的设备。本机测试可选 127.0.0.1。</p>
            ) : d.capture ? (
              <b className="rd-mint">
                {!d.online
                  ? "已离线"
                  : !d.ready
                    ? "等待客户端就绪"
                    : d.capture.level === "deep"
                      ? "深度调试已就绪"
                      : "追踪已就绪"}{" "}
                · {clock(d.capture.until)} 结束
              </b>
            ) : !d.level || d.expires <= v.now ? (
              <p>请在客户端重新配对并授权「任务追踪」。</p>
            ) : (
              <small>{d.online ? "可追踪接下来的新任务" : "设备离线，仅可回放"} · 保留 7 天</small>
            )}
          </div>
          <div className="rd-flow">
            <button onClick={() => pair(v.id)}>管理测试设备</button>
            {d?.capture ? (
              <button className="primary" disabled={!!busy} onClick={() => act("stop")}>
                停止追踪
              </button>
            ) : (
              d?.level && (
                <>
                  {d.level === "deep" && (
                    <button
                      disabled={!!busy || !d.online}
                      onClick={() => {
                        if (confirm("将接收输入、输出和上下文等脱敏片段。请确认同事正在使用测试数据。"))
                          act("start", { level: "deep" });
                      }}
                    >
                      深度调试
                    </button>
                  )}
                  <button className="primary" disabled={!!busy || !d.online} onClick={() => act("start")}>
                    开始追踪 10 分钟
                  </button>
                </>
              )
            )}
          </div>
        </div>
      )}
      {v && d?.capture && v.run && !v.runs.find((x) => x.run === v.run)?.current && (
        <div className="rd-flow">
          <small>正在查看历史任务</small>
          {v.runs.some((x) => x.current) ? (
            <button onClick={() => select(d.id, v.runs.find((x) => x.current)!.run)}>查看本次新任务</button>
          ) : (
            <small>等待本次追踪的新任务</small>
          )}
        </div>
      )}
      {v && d && (
        <div className="lt-grid">
          <div className="rd-card lt-runs">
            <b>最近任务 · {v.runs.length}</b>
            {!v.runs.length && <p>暂无追踪记录</p>}
            {v.runs.map((r) => (
              <button
                className="rd-device"
                key={r.run}
                aria-pressed={r.run === v.run}
                disabled={!!busy}
                onClick={() => select(v.id, r.run)}
              >
                <span>
                  {short(r.at)}
                  <small>{r.label || "主对话"}</small>
                  <small>
                    {r.run.slice(0, 7)} · {r.n} 条
                  </small>
                  {r.mark && <small>{verdicts[r.mark.verdict]}</small>}
                </span>
              </button>
            ))}
          </div>
          {v.run && v.events.length ? (
            <Trail manage={manage} key={v.id + v.run} v={v} busy={busy} act={act} answer={answer} />
          ) : (
            <div className="rd-card">
              <b>{d.capture ? "等待新任务" : "尚未选中任务"}</b>
              <p>
                {d.capture
                  ? "请在客户端看到「正在追踪任务」后发起新对话。"
                  : "从左侧选择历史任务，或开启追踪后在 LOOP 发起新对话。"}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
