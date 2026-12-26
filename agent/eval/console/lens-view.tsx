import { useEffect, useState } from "react";
import type { DeviceRegression, Experiment, LensCall, LensMode } from "../../../shared/lens";
import type { LensList, LensDetail, Experiments, FrozenBatch } from "./lens-api";
import type { Change, preview, judge } from "./lens-lab";
import type { Finding } from "./lens-analysis";

const format = (n: number) => n.toLocaleString("zh-CN");
const time = (t: number) =>
  new Date(t).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
const titles = { off: "已关闭", stats: "统计采集", deep: "深度采集" };
const json = (value: unknown) => JSON.stringify(value, null, 2);
type Row = LensList["rows"][number];
type Request = <T>(command: unknown) => Promise<T>;
function Recommendation({ item }: { item: Finding }) {
  return (
    <div className="lensNote">
      <b className={item.level === "drift" ? "red" : "warn"}>
        第 {item.call} 次 · {item.title}
      </b>
      <p>{item.evidence}</p>
      <p>{item.fix}</p>
      <small>验证目标　{item.target}</small>
    </div>
  );
}
function Regression({ api, id, trial, saved }: { api: Request; id: string; trial: string; saved?: DeviceRegression }) {
  const [report, setReport] = useState(saved);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  async function check() {
    setLoading(true);
    setError("");
    try {
      const r = await api<{ regression: DeviceRegression }>({ op: "regression", id, trial });
      setReport(r.regression);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }
  return <div className="lensNote">
    <button disabled={loading} onClick={check}>{loading ? "正在核对…" : "核对真机回归"}</button>
    {report && <>
      <p>导航包 {report.bundle} · 候选 {report.candidate} · {report.passed ? "回归通过" : "未通过"}</p>
      <p>真机 {report.pairs} 对 · 基线通过 {report.baselinePassed} 次 · 更新通过 {report.candidatePassed} 次 ·
        {report.checksFailed.length ? " 守卫失败 " + report.checksFailed.join("、") : " 7 项守卫通过"}</p>
      <small>报告 {report.reportId} · 数据集 {report.dataset}</small>
    </>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

function Review({ api, id, entry }: { api: Request; id: string; entry: Pick<Experiment, "trial" | "status" | "note"> }) {
  const [note, setNote] = useState(entry.note ?? "");
  const [status, setStatus] = useState(entry.status ?? "待复核");
  const [message, setMessage] = useState("");
  async function save() {
    try {
      await api({ op: "review", id, trial: entry.trial, note, status });
      setMessage("已保存 · " + status);
    } catch (e) {
      setMessage((e as Error).message);
    }
  }
  return (
    <div className="row">
      <select aria-label="审核结论" value={status} onChange={(e) => setStatus(e.target.value)}>
        {["待复核", "通过", "退步"].map((s) => (
          <option key={s}>{s}</option>
        ))}
      </select>
      <input
        aria-label="审核依据"
        style={{ flex: 1 }}
        maxLength={500}
        placeholder="审核依据，例如数量正确、未提议发布"
        value={note}
        onChange={(e) => setNote(e.target.value)}
      />
      <button disabled={!note.trim()} onClick={save}>
        保存审核
      </button>
      <small>{message}</small>
    </div>
  );
}
function Components({ call, findings }: { call: LensCall; findings: Finding[] }) {
  const [filter, setFilter] = useState("");
  const counts = new Map<string, number>();
  for (const p of call.parts) counts.set(p.kind, (counts.get(p.kind) ?? 0) + p.chars);
  const groups = [...counts].sort((a, b) => b[1] - a[1]);
  const flagged = new Set(findings.flatMap((f) => f.components));
  return (
    <>
      <div className="lensBar">
        {groups.map(([name, size], i) => (
          <div key={name} title={name} style={{ flex: size, background: "var(--lens" + (i % 7) + ")" }} />
        ))}
      </div>
      <div className="row lensLegend">
        {groups.map(([name, size], i) => (
          <button key={name} aria-pressed={filter === name} onClick={() => setFilter(filter === name ? "" : name)}>
            <i style={{ background: "var(--lens" + (i % 7) + ")" }} />
            {name}{" "}
            <code>
              {format(size)} · {((100 * size) / call.chars).toFixed(1)}%
            </code>
          </button>
        ))}
      </div>
      <small>
        按脱敏后的片段字符统计，省略分隔符与媒体数据。
        {call.requestChars && "原始请求体共 " + format(call.requestChars) + " 字符。"}
      </small>
      <div className="lensParts">
        {call.parts.map(
          (part, i) =>
            (!filter || part.kind === filter) && (
              <details key={i}>
                <summary>
                  <span className={flagged.has(part.id) ? "warn" : ""}>{part.id}</span>　{part.kind}
                  <code>{format(part.chars)} 字符</code>
                </summary>
                <small>{[part.source, part.reason, part.rev].filter(Boolean).join(" · ")}</small>
                {part.text && <pre>{part.kind === "工具定义" ? json(JSON.parse(part.text)) : part.text}</pre>}
              </details>
            ),
        )}
      </div>
    </>
  );
}
function Lab({ detail, index, list, api }: { detail: LensDetail; index: number; list: LensList; api: Request }) {
  const { run, analysis, changes } = detail;
  const call = run.calls[index];
  const [change, setChange] = useState<Change>({ remove: [], edits: {} });
  const [sample, setSample] = useState<ReturnType<typeof preview>>();
  const [report, setReport] = useState<Awaited<ReturnType<typeof judge>>>();
  const [trials, setTrials] = useState<Experiments>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [count, setCount] = useState(1);
  const [cap, setCap] = useState(list.targets[0]?.cap);
  const [batch, setBatch] = useState<string[]>([]);
  const [models, setModels] = useState(false);
  const [frozen, setFrozen] = useState<FrozenBatch>();
  const target = list.targets.find((t) => t.cap === cap);
  const other = list.targets.find(t => t.cap !== cap && t.model !== target?.model && t.protocol === target?.protocol);
  const paired = other && call.protocol === (other.protocol === "anthropic" ? "anthropic-messages" : "openai-completions");
  function resetPair() {
    setFrozen(undefined);
    setTrials(undefined);
    setError("");
  }
  const parts = call.parts.filter((p) => changes[index].includes(p.id));
  const order = change.order ?? parts.filter((p) => p.kind !== "摘要").map((p) => p.id);
  const suggestions = new Set(
    analysis.findings.filter((f) => f.call === index + 1 && f.code === "tools").flatMap((f) => f.components),
  );
  const update = (value: Change) => {
    setChange(value);
    setSample(undefined);
    setTrials(undefined);
    setError("");
  };
  const toggle = (names: string[], name: string) =>
    names.includes(name) ? names.filter((n) => n !== name) : [...names, name];
  async function runExperiment(op: "preview" | "judge" | "compare" | "freeze" | "models") {
    setError("");
    setBusy(true);
    const common = { op, cap, model: target?.model, provider: target?.provider, id: run.id, index, change };
    try {
      if (op === "freeze" || op === "models") {
        const pair = { op, ids: [run.id, ...batch], index, repeats: count, baseline: target, candidate: other };
        if (op === "freeze") {
          resetPair();
          setFrozen(await api(pair));
        } else {
          setFrozen(undefined);
          setTrials(await api({ ...pair, dataset: frozen?.dataset }));
        }
      }
      if (op === "preview") setSample(await api(common));
      if (op === "judge") setReport(await api({ ...common, chain: detail.chain.map((r) => r.id) }));
      if (op === "compare") setTrials(await api({ ...common, ids: [run.id, ...batch], repeats: count }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (!call.body) return <p>深度采集的文本请求支持编辑和回放。</p>;
  return (
    <fieldset disabled={busy}>
      {target && <div className="filters">
        <button aria-pressed={!models} onClick={() => { setModels(false); resetPair(); }}>调整上下文</button>
        <button aria-pressed={models} onClick={() => { setModels(true); resetPair(); }}>只换模型</button>
      </div>}
      {!models && <>
      <div className="row">
        <b>离线消融</b>
        <button className="link" onClick={() => update({ remove: [], edits: {} })}>
          还原
        </button>
      </div>
      <p>编辑当前请求的模块，清空正文可移除。历史工具结果沿用快照。</p>
      {[...parts]
        .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
        .map((p) => (
          <details key={p.id}>
            <summary>
              {p.id}　{p.chars} 字符　{Object.hasOwn(change.edits, p.id) && "已编辑"}
            </summary>
            <textarea
              aria-label={p.id}
              rows={5}
              value={change.edits[p.id] ?? p.text}
              onChange={(e) => update({ ...change, edits: { ...change.edits, [p.id]: e.target.value } })}
            />
            {order.indexOf(p.id) > 0 && (
              <button
                onClick={() => {
                  const next = [...order],
                    pos = order.indexOf(p.id);
                  next.splice(pos, 1);
                  next.splice(pos - 1, 0, p.id);
                  update({ ...change, order: next });
                }}
              >
                上移一个模块
              </button>
            )}
          </details>
        ))}
      {!!call.tools.length && (
        <details open>
          <summary>
            延迟加载工具 · 已选 {change.remove.length} / {call.tools.length}
          </summary>
          {!!suggestions.size && (
            <button className="link" onClick={() => update({ ...change, remove: [...suggestions] })}>
              选中建议延迟的 {suggestions.size} 个工具
            </button>
          )}
          <div className="row lensChoices">
            {call.tools.map((t) => (
              <button
                key={t}
                aria-pressed={change.remove.includes(t)}
                onClick={() => update({ ...change, remove: toggle(change.remove, t) })}
              >
                {t}
              </button>
            ))}
          </div>
        </details>
      )}
      <button className="primary" onClick={() => runExperiment("preview")}>
        预览差异
      </button>
      {sample && (
        <div className="lensNote">
          <b>
            脱敏请求体 · {format(sample.before.chars)} → {format(sample.after.chars)} 字符
          </b>
          <p>
            工具 {sample.before.tools} → {sample.after.tools}　估算 Token {format(sample.before.estimate)} →{" "}
            {format(sample.after.estimate)}
          </p>
          <details>
            <summary>候选请求</summary>
            <pre>{json(sample.body)}</pre>
          </details>
        </div>
      )}
      </>}
      {target ? (
        <>
          <h3>{models ? "基线模型" : "模型复核与对照"}</h3>
          <select
            aria-label="评测模型"
            value={cap}
            onChange={(e) => {
              setCap(e.target.value as typeof cap);
              setReport(undefined);
              resetPair();
            }}
          >
            {list.targets.map((t) => (
              <option key={t.cap} value={t.cap}>
                {t.cap} · {t.provider} / {t.model} · {t.protocol}
              </option>
            ))}
          </select>
          {models ? (paired ? <p>候选模型　{other.provider} / {other.model} · {other.protocol}</p>
            : <p role="alert">请在对话和回复中配置与当前请求同协议的两个不同模型。</p>) : <>
          <p>
            复核发送以下 {detail.chain.length}{" "}
            条关联记录的脱敏原话、请求和执行结果。对照只发送所选轮次的两份快照。模型可能计费，工具调用只记录提议。
          </p>
          <p>
            {detail.chain.map((r) => r.method).join(" → ")}
            {detail.chain.some((r) => r.media) && " · 含附件，仅供离线检查"}
          </p>
          <button disabled={!run.question || detail.chain.some((r) => r.media)} onClick={() => runExperiment("judge")}>
            发送给模型复核 · 2 次
          </button>
          {report && (
            <div className="lensNote">
              <b>独立意图提取</b>
              <p>{report.intent}</p>
              <b>评审意见</b>
              <p>{report.report}</p>
            </div>
          )}
          </>}
          <details>
            <summary>加入同轮次的回归样本 · 已选 {batch.length}</summary>
            {list.rows
              .filter((r) => r.mode === "deep" && r.id !== run.id && r.calls > index)
              .map((r) => (
                <label key={r.id}>
                  <input
                    type="checkbox"
                    checked={batch.includes(r.id)}
                    onChange={() => {
                      setBatch(toggle(batch, r.id));
                      resetPair();
                    }}
                  />
                  {r.question ?? r.method} · {time(r.at)}
                </label>
              ))}
          </details>
          <div className="row">
            <select
              aria-label="对照次数"
              value={count}
              onChange={(e) => {
                setCount(Number(e.target.value));
                resetPair();
              }}
            >
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n} 组对照
                </option>
              ))}
            </select>
            {models ? <button className="primary" disabled={!paired || (batch.length + 1) * count > 10}
              onClick={() => runExperiment("freeze")}>预览固定快照</button> : <button
              disabled={
                !sample ||
                call.parts.some((p) => p.kind === "附件") ||
                (batch.length + 1) * count > 10 ||
                (call.protocol === "anthropic-messages") !== (target.protocol === "anthropic")
              }
              onClick={() => runExperiment("compare")}
            >
              发送 A/B 请求 · {(batch.length + 1) * count * 2} 次
            </button>}
          </div>
          {models ? <small>同一轮次复用上下文和已有工具结果，只记录新提议。单批上限 10 组。</small>
            : <small>先预览差异，选择同协议模型。单批上限 10 组。</small>}
          {models && frozen && other && <div className="lensNote">
            <b>数据集 {frozen.dataset}</b>
            {frozen.snapshots.map(s => <details key={s.id}>
              <summary>快照 {s.snapshot} · {s.tools} 个工具 · {s.environment ? "环境 " + s.environment : "无设备环境记录"}</summary>
              <pre>{json(s.body)}</pre>
            </details>)}
            <p>将以上脱敏快照分别发送给 {target.provider} / {target.model} 和 {other.provider} / {other.model}，可能计费。</p>
            <div className="row"><button onClick={resetPair}>取消</button>
              <button className="primary" onClick={() => runExperiment("models")}>发送模型对照 · {frozen.snapshots.length * count * 2} 次</button>
            </div>
          </div>}
          {trials?.results.map((row) => (
            <div key={row.id} className="lensNote">
              <b>{list.rows.find((r) => r.id === row.id)?.question ?? row.id}</b>
              <div className="compare">
                {[row.baseline, row.variant].map((v, i) => (
                  <div key={i}>
                    <b>{i ? "候选" : "基线"} · {models && i ? other?.model : target.model}</b>
                    <p>
                      可评决策 {v.evaluable} · 疑似偏离 {v.drift} · 未完整 {v.incomplete} · 缺后续结果 {v.unfrozen} · 工具提议{" "}
                      {v.calls} · 中位 / P95 {v.medianMs} / {v.p95Ms} ms
                      {v.missingCost < v.results.length && " · 已计费用 ¥" + v.costCny.toFixed(6)}
                      {v.missingCost > 0 && " · 费用缺测 " + v.missingCost + " 次"}
                    </p>
                    {v.results.map((r, j) => (
                      <details key={j}>
                        <summary>
                          第 {j + 1} 组 · 输入 {r.input ?? "未知"} Token
                        </summary>
                        <p>{r.text}</p>
                        {r.incomplete && <small>回复不完整 · {r.stop}</small>}
                        {r.evidence.map((text, i) => (
                          <p className="warn" key={i}>
                            {text}
                          </p>
                        ))}
                        {r.unfrozen.length > 0 && <small>缺少匹配的工具结果，后续未验证</small>}
                        <pre>{json(r.decisions)}</pre>
                      </details>
                    ))}
                  </div>
                ))}
              </div>
              {models && row.id === run.id && !!run.publicRoutes?.length && <Regression key={"regression-" + row.trial} api={api} id={run.id} trial={row.trial}/>}
              <Review key={row.trial} api={api} id={row.id} entry={row} />
            </div>
          ))}
        </>
      ) : (
        <p>
          {list.mode
            ? "配置 Loop 对话或回复模型后，可运行模型复核和 A/B 对照。"
            : "示例支持离线预览。本地工作区可选模型复核与 A/B 对照。"}
        </p>
      )}
      {busy && <p role="status">正在评测…</p>}
      {error && (
        <p role="alert" className="red">
          {error}
        </p>
      )}
    </fieldset>
  );
}

function Inspector({
  detail,
  list,
  api,
  open,
}: {
  detail: LensDetail;
  list: LensList;
  api: Request;
  open: (id: string) => void;
}) {
  const { run, analysis } = detail;
  const [step, setStep] = useState(0);
  const [tab, setTab] = useState(0);
  const index = Math.min(step, run.calls.length - 1);
  const call = run.calls[index];
  const diff = analysis.calls[index];
  const issues = analysis.findings.filter((f) => f.call === index + 1);
  const related = list.rows.filter((r) => r.id !== run.id && detail.chain.some((item) => item.id === r.id));
  return (
    <section>
      <div className="row">
        <small>
          {time(run.at)} · {run.method} {run.wake && "· 唤醒"} · {run.route || run.trace} · {run.outcome ?? "未结束"}
        </small>
        {analysis.firstDrift && (
          <button
            className="link"
            onClick={() => {
              setStep(analysis.firstDrift! - 1);
              setTab(1);
            }}
          >
            首次疑似偏离 · 请求 {analysis.firstDrift}
          </button>
        )}
      </div>
      <h2>{run.question || run.task || "仅统计请求成分"}</h2>
      {run.question && run.task && <p>交接任务　{run.task}</p>}
      <div className="row">
        {analysis.labels.map((label) => (
          <span className="tag mint" key={label}>
            {label}
          </span>
        ))}
        {related.map((r) => (
          <button className="link" key={r.id} onClick={() => open(r.id)}>
            关联 {r.method} · {time(r.at)} →
          </button>
        ))}
      </div>
      {run.previous && (
        <details>
          <summary>上轮用户原话</summary>
          <p>{run.previous}</p>
        </details>
      )}
      {run.answer && (
        <details>
          <summary>最终回复{run.costCny !== undefined && " · ¥" + run.costCny.toFixed(4)}</summary>
          <p>{run.answer}</p>
        </details>
      )}
      {run.experiments?.map(item => {
        const partial = (item.results as {incomplete?:boolean})?.incomplete;
        return <details key={item.trial}>
          <summary>
            {item.index === undefined ? "模型复核" : "第 " + (item.index + 1) + " 次请求对照"} · {time(item.at)} ·{" "}
            {item.model}{item.candidate && " → " + item.candidate.model} · {partial ? "未完成" : item.status ?? "待复核"}
          </summary>
          {item.candidate && <p>数据集 {item.dataset} · 快照 {item.snapshot} · {item.provider} / {item.model} → {item.candidate.provider} / {item.candidate.model}</p>}
          {item.change !== undefined && <pre>{json(item.change)}</pre>}
          <pre>{json(item.results)}</pre>
          {partial && <p role="status">仅保存已返回的结果，重新预览后可另做一组对照。</p>}
          {item.candidate && !partial && !!run.publicRoutes?.length && <Regression api={api} id={run.id} trial={item.trial} saved={item.regression}/>}
          {!partial && <Review api={api} id={run.id} entry={item} />}
        </details>;
      })}
      {run.events.length > 0 && (
        <details>
          <summary>手机执行轨迹 · {run.events.length} 条</summary>
          {run.events.map((event, i) => (
            <p key={i}>
              {time(event.at)}　{event.name}　{event.status}
            </p>
          ))}
        </details>
      )}
      {call && (
        <>
          <div className="lensSteps">
            {run.calls.map((c, i) => (
              <button key={c.id} aria-pressed={i === index} onClick={() => setStep(i)}>
                <b>
                  {i + 1} · {c.role}
                </b>
                <small>
                  {format(c.chars)} 字符 · {c.stop}
                </small>
              </button>
            ))}
          </div>
          <div className="row">
            <b>{call.model}</b>
            <small>
              {call.protocol} · {call.ms ?? "—"} ms · {call.status} {call.stop}
            </small>
          </div>
          <p>
            输入 {call.input ?? "—"} · 命中缓存 {call.cached ?? "—"} · 输出 {call.output ?? "—"} Token　{call.tools.length}{" "}
            个工具
          </p>
          {call.omitted && <p className="warn">{call.omitted}</p>}
          <div className="filters">
            {["请求成分", "诊断 · " + issues.length, "输出与执行", "请求差异", "实验室"].map((title, i) => (
              <button key={i} aria-pressed={i === tab} onClick={() => setTab(i)}>
                {title}
              </button>
            ))}
          </div>
          {tab === 0 && (
            <>
              <Components key={call.id} call={call} findings={issues} />
              {call.body && (
                <details>
                  <summary>完整请求 · 已脱敏</summary>
                  <pre>{json(call.body)}</pre>
                </details>
              )}
            </>
          )}
          {tab === 1 &&
            (issues.length ? (
              issues.map((f, i) => <Recommendation key={i} item={f} />)
            ) : (
              <p>{run.mode === "stats" ? "当前仅有统计。深度采集可核对原话与决策。" : "本轮没有命中诊断规则。"}</p>
            ))}
          {tab === 2 && (
            <>
              <p>{call.text || (run.mode === "stats" ? "仅保留调用状态" : "本轮无可见正文")}</p>
              {call.decisions.map((d) => (
                <div key={d.id} className="lensNote">
                  <b>模型提议 · {d.name}</b>
                  {d.args !== undefined && <pre>{json(d.args)}</pre>}
                  <p>工具结果 · {d.status || "未观测到"}</p>
                  {d.result !== undefined && <pre>{json(d.result)}</pre>}
                </div>
              ))}
            </>
          )}
          {tab === 3 &&
            (index === 0 ? (
              <p>这是首次请求。选择后续请求查看增减。</p>
            ) : (
              <>
                <b>
                  相对上轮 {diff.delta >= 0 ? "+" : ""}
                  {diff.delta} 字符
                </b>
                {[diff.added, diff.removed].map((parts, i) => (
                  <div key={i}>
                    <h3>
                      {i ? "移除" : "新增"} · {parts.length}
                    </h3>
                    {parts.map((p, j) => (
                      <details key={j}>
                        <summary>
                          {p.id} · {p.chars} 字符
                        </summary>
                        <pre>{p.text}</pre>
                      </details>
                    ))}
                  </div>
                ))}
              </>
            ))}
          {tab === 4 && <Lab key={call.id} detail={detail} index={index} list={list} api={api} />}
        </>
      )}
    </section>
  );
}

function Health({ list, open }: { list: LensList; open: (id: string) => void }) {
  const tools = new Map<string, { seen: number; called: number }>();
  for (const row of list.rows) {
    for (const name of row.tools) {
      const stats = tools.get(name) ?? { seen: 0, called: 0 };
      stats.seen++;
      tools.set(name, stats);
    }
    for (const name of row.invoked) {
      const stats = tools.get(name);
      if (stats) stats.called++;
    }
  }
  return (
    <div className="layout">
      <section>
        <b>工具可见与提议次数</b>
        {[...tools]
          .sort((a, b) => b[1].seen - a[1].seen)
          .map(([name, v]) => (
            <div className="lensTool" key={name}>
              <code>{name}</code>
              <small>
                {v.seen} / {v.called}
              </small>
            </div>
          ))}
      </section>
      <section>
        <b>优化建议 · 按涉及任务数排序</b>
        {list.pool.map(({ finding, ids }) => (
          <div key={finding.code}>
            <Recommendation item={finding} />
            <div className="row">
              <small>{ids.length} 个任务</small>
              {ids.slice(0, 5).map((id) => (
                <button key={id} className="link" onClick={() => open(id)}>
                  {time(list.rows.find((r) => r.id === id)!.at)} →
                </button>
              ))}
            </div>
          </div>
        ))}
        {!list.pool.length && <p>当前没有命中规则的任务。</p>}
      </section>
    </div>
  );
}
export function Lens({ demo, trace }: { demo: boolean; trace?: string }) {
  const [list, setList] = useState<LensList>();
  const [detail, setDetail] = useState<LensDetail>();
  const [id, setId] = useState("");
  const [query, setQuery] = useState("");
  const [health, setHealth] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const api: Request = async (command) => {
    const response = await fetch("/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ space: demo ? "demo" : "local", lens: command }),
    });
    const data = await response.json();
    if (!response.ok) throw Error(data.error || "Lens 请求失败");
    return data;
  };
  async function refresh(op = "list", mode?: LensMode) {
    if (op === "clear" && !confirm("关闭采集并删除全部 Lens 本机记录？")) return;
    if (
      mode === "deep" &&
      !confirm(
        "接下来 24 小时，本机 Loop 将记录经自动脱敏的用户原话、模型输入输出与工具参数和结果。可能包含个人信息。开启深度采集？",
      )
    )
      return;
    setBusy(true);
    setError("");
    try {
      const next = await api<LensList>({ op, mode });
      setList(next);
      if (trace && !id) {
        const match = next.traces[trace];
        if (!match) setError("没有找到对应的手机请求，记录可能未采集或已过期。");
        setId(match ?? "");
      } else if (!next.rows.find((r) => r.id === id)) {
        setId(trace ? "" : next.rows[0]?.id ?? "");
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);
  useEffect(() => {
    let live = true;
    setDetail(undefined);
    if (id && list)
      api<LensDetail>({ op: "show", id })
        .then((d) => {
          if (live) setDetail(d);
        })
        .catch((e) => {
          if (live) setError(e.message);
        });
    return () => {
      live = false;
    };
  }, [id, list]);
  if (!list) return <p>{error || "正在读取请求…"}</p>;
  const open = (id: string) => {
    setQuery("");
    setHealth(false);
    setId(id);
  };
  const rows = list.rows.filter((r) =>
    [r.question, r.route, r.method, ...r.roleNames].join(" ").toLowerCase().includes(query.toLowerCase()),
  );
  const total = (field: "calls" | "measured" | "tokens") => list.rows.reduce((n, r) => n + r[field], 0);
  return (
    <div className="lens">
      <div className="row lensHead">
        {demo ? (
          <small>示例使用当前仓库组装的请求和模拟回复。切换到本地工作区即可采集。</small>
        ) : (
          <>
            {(["off", "stats", "deep"] as const).map((mode) => (
              <button disabled={busy} aria-pressed={mode === list.mode} key={mode} onClick={() => refresh("configure", mode)}>
                {mode === "off" ? "关闭采集" : titles[mode]}
              </button>
            ))}
            <small>{list.mode === "off" ? "默认关闭" : time(list.until!) + " 自动关闭"}</small>
            <button className="danger" disabled={busy} onClick={() => refresh("clear")}>
              清空记录
            </button>
          </>
        )}
        <button className="link" disabled={busy} onClick={() => refresh()}>
          刷新
        </button>
      </div>
      {error && (
        <p className="red" role="alert">
          {error}
        </p>
      )}
      <div className="lensStats">
        {[
          ["任务", list.rows.length],
          ["模型请求", total("calls")],
          ["有诊断项", list.rows.filter((r) => r.issues).length],
          ["疑似偏离", list.rows.filter((r) => r.drift).length],
          ["输入 Token · " + total("measured") + " 次有用量", total("measured") ? format(total("tokens")) : "—"],
        ].map(([name, n]) => (
          <div key={name}>
            <small>{name}</small>
            <b>{n}</b>
          </div>
        ))}
      </div>
      <div className="filters">
        <button aria-pressed={!health} onClick={() => setHealth(false)}>
          任务透视
        </button>
        <button aria-pressed={health} onClick={() => setHealth(true)}>
          优化建议 · {list.pool.length}
        </button>
      </div>
      {!list.rows.length ? (
        <section>
          <h2>等待本机模型请求</h2>
          <p>
            统计采集保留 7 天的成分与用量。深度采集保留 24 小时的脱敏正文，并支持回放。开启后在已更新的 Loop
            中发一条消息，再点刷新。
          </p>
        </section>
      ) : health ? (
        <Health list={list} open={open} />
      ) : (
        <div className="layout">
          <aside>
            <div className="search">
              <input
                type="search"
                aria-label="搜索任务"
                placeholder="搜索原话、路由或角色"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <div className="scroll">
              {rows.map((r: Row) => (
                <button key={r.id} className="item" aria-pressed={r.id === id} onClick={() => setId(r.id)}>
                  <div>
                    {r.method} · {r.route || titles[r.mode]}
                    <em>{time(r.at)}</em>
                  </div>
                  <p>{r.question || "仅成分统计"}</p>
                  <small>
                    {r.calls} 次请求　{r.measured ? format(r.tokens) + " 输入 Token" : ""}　
                    <span className={r.drift ? "red" : "warn"}>
                      {r.drift ? "疑似偏离" : r.issues ? r.issues + " 项提示" : ""}
                    </span>
                  </small>
                  {!!r.trials && (
                    <small>
                      {r.trials} 次实验 · {r.review ?? "待复核"}
                    </small>
                  )}
                </button>
              ))}
              {!rows.length && <p className="sidehead">未找到任务</p>}
            </div>
          </aside>
          {detail?.run.id === id && <Inspector key={id} detail={detail} list={list} api={api} open={open} />}
        </div>
      )}
    </div>
  );
}
