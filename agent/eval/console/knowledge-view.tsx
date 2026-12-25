import { useEffect, useState } from "react";
import type { AppReport, PhoneKnowledge } from "./phone-knowledge";

type Skill = AppReport["skills"][number];
const stateName: Record<string, string> = {
  expired: "已过期",
  suspended: "本机已停用",
  withdrawn: "已撤回",
  invalid: "失效",
  stale: "待复验",
  archived: "已归档",
  active: "已启用",
  trusted: "可信",
  candidate: "候选",
};
const regions: Record<string, string> = { left: "左栏", right: "右栏", top: "顶部", bottom: "底部", main: "主区域" };
const layout: Record<string, string> = { portrait: "竖屏", landscape: "横屏", square: "方屏", unknown: "未知布局" };
const date = (v?: number) =>
  v && Number.isFinite(v) ? new Date(v).toLocaleString("zh-CN", { hour12: false }) : "未记录";
const label = (s: Skill) => [s.source, s.appVersion || "未知版本", s.steps.join(" → "), s.rev].join(" · ");
const key = (s: Skill) => s.id + "/" + s.rev;

function compareFields(skill: Skill) {
  const route = skill.route;
  return {
    来源: skill.source,
    版本标识: skill.rev,
    状态: stateName[skill.state] ?? "未知",
    应用版本: skill.appVersion || "未记录",
    操作: skill.steps.join(" → "),
    语言与布局: route ? route.language + " · " + layout[route.from.layout] : "未记录",
    定位: route ? (route.label === "text" ? "文字" : "描述") : "未记录",
    起点: route ? route.from.skeleton + " · " + route.from.anchors.join("、") : "未记录",
    终点: route ? route.to.skeleton + (route.to.input ? " · 有输入框" : "") : "未记录",
    登记或核验: date(skill.at),
    过期时间: date(skill.expires),
    撤回引用: skill.rollback ?? "—",
  };
}

export function KnowledgeView({
  demo,
  openCloud,
  openLens,
}: {
  demo: boolean;
  openCloud: (id: string, bundle: string) => void;
  openLens: (trace: string) => void;
}) {
  const prefix = demo ? "demo-knowledge-" : "local-knowledge-";
  const [data, show] = useState<PhoneKnowledge>();
  const [tick, refresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [scope, select] = useState(sessionStorage.getItem(prefix + "scope") ?? "");
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    fetch("/api", {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ space: demo ? "demo" : "local", inventory: "phone" }),
    })
      .then(async (r) => {
        if (!r.ok) throw Error();
        const result = await r.json();
        if (!controller.signal.aborted) show(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("应用知识读取失败，请刷新重试。");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [demo, tick]);
  const current = data?.apps.find((a) => a.scope === scope) ?? data?.apps[0];
  return (
    <div className="phoneKnowledge">
      <div className="heading">
        <small>{demo ? "示例分区 · 模拟搜索入口更新与失败记录" : "本机只读快照 · 同一应用按手机与账号范围分区"}</small>
        <button disabled={loading} onClick={() => refresh((n) => n + 1)}>
          {loading ? "正在读取…" : "刷新应用知识"}
        </button>
      </div>
      {error && (
        <p className="red" role="alert">
          {error}
          {data && " 以下为上次快照。"}
        </p>
      )}
      {data?.warnings.map((w) => (
        <p className="warn" role="alert" key={w}>
          {w}
        </p>
      ))}
      {current && data ? (
        <div className="layout">
          <aside>
            <div className="sidehead">
              应用与分区 <small>{data.apps.length} 个分区</small>
            </div>
            <div className="scroll">
              {data.apps.map((a) => (
                <button
                  className="item"
                  key={a.scope}
                  aria-pressed={a === current}
                  onClick={() => {
                    select(a.scope);
                    sessionStorage.setItem(prefix + "scope", a.scope);
                  }}
                >
                  <div>
                    <span>{a.name}</span>
                    <em className={a.failures.length ? "warn" : ""}>{a.failures.length} 次偏离</em>
                  </div>
                  <p>
                    {a.pages.length} 个页面 · {a.paths.length} 条流程 · {a.skills.length} 个技能版本
                  </p>
                  <small>分区 {a.scope.slice(0, 8)}</small>
                </button>
              ))}
            </div>
          </aside>
          <AppDetail
            key={current.scope}
            app={current}
            prefix={prefix + current.scope}
            openCloud={demo ? undefined : openCloud}
            openLens={demo ? undefined : openLens}
          />
        </div>
      ) : (
        !loading &&
        !error && <section className="empty">还没有可读的应用分区。完成一次手机任务后，刷新应用知识。</section>
      )}
    </div>
  );
}

function AppDetail({
  app,
  prefix,
  openCloud,
  openLens,
}: {
  app: AppReport;
  prefix: string;
  openCloud?: (id: string, bundle: string) => void;
  openLens?: (trace: string) => void;
}) {
  const [choice, pick] = useState(sessionStorage.getItem(prefix + "-skill") ?? "");
  const [baseline, choose] = useState(sessionStorage.getItem(prefix + "-base") ?? "");
  const [selected, setFailure] = useState(sessionStorage.getItem(prefix + "-failure") ?? "");
  const failure = app.failures.find((f) => f.run + f.id + f.rev === selected);
  const skill = failure
    ? app.skills.find((s) => s.id === failure.id && s.rev === failure.rev)
    : (app.skills.find((s) => key(s) === choice) ?? app.skills[0]);
  const alternatives = app.skills.filter((s) => s !== skill);
  const prior =
    alternatives.find((s) => key(s) === baseline) ??
    alternatives.find((s) => s.id === skill?.id) ??
    alternatives.find((s) => s.route && skill?.route && s.state === "active");
  const before = prior && compareFields(prior),
    after = skill && compareFields(skill);
  const bookId = skill?.book ?? failure?.id;
  const focus = app.paths.find((p) => p.id === bookId);
  const affected = skill?.route
    ? [skill.route.from, skill.route.to].flatMap((route) =>
        app.pages.filter((p) => p.fingerprints.includes(route.skeleton)).map((p) => p.id),
      )
    : [];
  const reset = () => {
    setFailure("");
    sessionStorage.removeItem(prefix + "-failure");
  };
  function inspect(f: AppReport["failures"][number]) {
    const value = f.run + f.id + f.rev;
    setFailure(value);
    sessionStorage.setItem(prefix + "-failure", value);
    choose("");
    sessionStorage.removeItem(prefix + "-base");
  }
  const pages = app.pages.filter((p) => !p.invalid);
  const profiles = app.pages.flatMap((page) => page.profiles.map((profile) => ({ ...profile, page: page.id })));
  return (
    <section>
      <div className="row">
        <h2>{app.name}</h2>
        {app.app !== app.name && <code>{app.app}</code>}
      </div>
      {!!app.tabs.length && <small>栏目约定　{app.tabs.join("、")}</small>}
      <div className="stats">
        <div>
          页面特征<b>{profiles.length}</b>
        </div>
        <div>
          有效页面<b>{pages.length}</b>
        </div>
        <div>
          可信导航边
          <b>
            {app.edges.filter((e) => e.state === "trusted").length} / {app.edges.length}
          </b>
        </div>
        <div>
          待验证技能<b>{app.skills.filter((s) => s.state === "candidate" || s.state === "stale").length}</b>
        </div>
      </div>
      <h3>任务类型覆盖</h3>
      {app.tasks && app.coverage.length ? (
        app.coverage.map((c) => (
          <p key={c.version}>
            {c.version}　{c.covered} / {app.tasks} 类有可信且已验证的流程 · {Math.round((c.covered * 100) / app.tasks)}%
          </p>
        ))
      ) : (
        <p>缺少可按版本核对的流程证据</p>
      )}
      {app.failures.length > 0 && (
        <>
          <h3>偏离步骤</h3>
          <div className="knowledgeFailures">
            {app.failures.map((f) => (
              <button
                className="ref"
                key={f.run + f.id + f.rev}
                aria-pressed={failure === f}
                onClick={() => inspect(f)}
              >
                <span>
                  {date(f.at)}　 第 {f.step} 步 · {f.action ?? "记录不完整"}
                  <br />
                  <code>
                    {f.id} · {f.rev}
                  </code>
                </span>
                <span className="tag">{f.recovered ? "后续核验通过" : "未通过核验"}</span>
              </button>
            ))}
          </div>
        </>
      )}
      {failure && (
        <div className="row">
          <button className="link" onClick={reset}>
            返回版本列表
          </button>
          {openLens && <button onClick={() => openLens(failure.run)}>在 Loop Lens 查看</button>}
          {failure.bundle && openCloud && (
            <button onClick={() => openCloud(failure.id, failure.bundle!)}>查看 Cloud 发布记录</button>
          )}
        </div>
      )}
      {failure && !skill && !focus && <p className="warn">本机已找不到当时的条目版本。</p>}
      {skill && after && (
        <>
          <h3>技能版本对比</h3>
          <div className="fields">
            <label>
              基线
              <select
                value={prior ? key(prior) : ""}
                onChange={(e) => {
                  choose(e.target.value);
                  sessionStorage.setItem(prefix + "-base", e.target.value);
                }}
              >
                {!prior && <option value="">{alternatives.length ? "选择基线" : "没有其他版本"}</option>}
                {alternatives.map((s) => (
                  <option key={key(s)} value={key(s)}>
                    {label(s)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              核对版本
              <select
                value={key(skill)}
                onChange={(e) => {
                  reset();
                  pick(e.target.value);
                  sessionStorage.setItem(prefix + "-skill", e.target.value);
                  choose("");
                  sessionStorage.removeItem(prefix + "-base");
                }}
              >
                {app.skills.map((s) => (
                  <option key={key(s)} value={key(s)}>
                    {label(s)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="table">
            <table>
              <thead>
                <tr>
                  <th>核对项</th>
                  <th>基线</th>
                  <th>核对版本</th>
                </tr>
              </thead>
              <tbody>
                {(Object.keys(after) as Array<keyof typeof after>).map((k) => (
                  <tr key={k}>
                    <td>{k}</td>
                    <td>{before?.[k] ?? "—"}</td>
                    <td className={before && before[k] !== after[k] ? "warn" : ""}>{after[k]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {skill.bundle && !failure && openCloud && (
            <button className="link" onClick={() => openCloud(skill.id, skill.bundle!)}>
              查看 Cloud 发布记录
            </button>
          )}
        </>
      )}
      <h3>页面图与 Profile</h3>
      {app.skills.some((s) => s.route && s.bundle) && (
        <div className="table">
          <table>
            <thead>
              <tr>
                <th>公共导航边</th>
                <th>适用环境</th>
                <th>现场证据</th>
              </tr>
            </thead>
            <tbody>
              {app.skills.map(
                (s) =>
                  s.route &&
                  s.bundle && (
                    <tr key={key(s)}>
                      <td>
                        <code>{s.route.from.skeleton}</code> → {s.steps.join(" → ")} →{" "}
                        <code>{s.route.to.skeleton}</code>
                        <p>
                          {stateName[s.state]} · {s.bundle}
                        </p>
                      </td>
                      <td>
                        {s.appVersion} · {s.route.language} · {layout[s.route.from.layout]}
                      </td>
                      <td>
                        {s.fixtures ?? 0} 份签名样本
                        <br />
                        {s.verifiedEdges ? "本机已核验落点" : "暂无本机验证边"}
                      </td>
                    </tr>
                  ),
              )}
            </tbody>
          </table>
        </div>
      )}
      {app.pages.length ? (
        <div className="table">
          <table>
            <thead>
              <tr>
                <th>页面</th>
                <th>特征及验证版本</th>
                <th>出边与证据</th>
              </tr>
            </thead>
            <tbody>
              {app.pages.map((p) => (
                <tr key={p.id}>
                  <td>
                    <code>{p.id}</code>
                    {p.home && " 首页"}
                    {p.invalid && " 失效"}
                    {affected.includes(p.id) && <div className="mint">关联页面</div>}
                  </td>
                  <td>
                    {p.profiles.map((row) => (
                      <div key={row.rev + row.appVersion + row.locale}>
                        {row.appVersion} {row.locale} · {layout[row.layout]} · {row.trusted ? "可信" : "待复验"}
                        <p>
                          {[
                            ...row.anchors,
                            ...row.containers.map((c) => regions[c]),
                            row.input && "输入框",
                            row.dynamic && "动态内容",
                          ]
                            .filter(Boolean)
                            .join("、")}
                        </p>
                        <small>
                          特征 {row.rev} · {row.success} / {row.total} 次相符
                        </small>
                      </div>
                    ))}
                    {!p.profiles.length && (p.version || "无特征记录")}
                  </td>
                  <td>
                    {app.edges
                      .filter((e) => e.from === p.id)
                      .map((e) => (
                        <p key={e.id}>
                          {e.action} → <code>{e.to}</code> · {stateName[e.state]}
                          <br />
                          <small>
                            {e.success} / {e.total} 次成功 · {e.negatives} 条反例
                          </small>
                        </p>
                      ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>本机尚未独立学习到页面</p>
      )}
      <h3>Playbook 证据</h3>
      {!app.paths.length && <p>尚未归纳出可核对的流程</p>}
      {app.paths.map((p) => (
        <details className="knowledgeBook" key={p.id + String(focus === p)} open={focus === p || undefined}>
          <summary>
            {p.steps.map((s) => s.action).join(" → ")} · {stateName[p.state]} · {p.success} / {p.total} 次成功
          </summary>
          <code>{p.id}</code>　{p.versions.join("、") || "缺少版本"}
          {p.steps.map((s, i) => (
            <p key={i} className={focus === p && failure?.step === i + 1 ? "warn" : ""}>
              第 {i + 1} 步　{s.from} → {s.action} → {s.to}
            </p>
          ))}
          {p.evidence.map((e, i) => (
            <div className="row" key={i}>
              <small>
                {date(e.at)} · {e.success ? "成功" : "失败"} · {e.run.slice(0, 8)}
              </small>
              {e.run && openLens && (
                <button className="link" onClick={() => openLens(e.run)}>
                  查看请求
                </button>
              )}
            </div>
          ))}
        </details>
      ))}
    </section>
  );
}
