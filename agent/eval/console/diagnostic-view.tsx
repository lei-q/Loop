import { useEffect, useRef, useState } from "react";
import {
  areas,
  modules,
  states,
  reasons,
  type Area,
  type View,
  type Device,
  type Item,
} from "../../../shared/diagnostic-model";
const time = (n: number) =>
  n
    ? new Date(n).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    : "尚未连接";
const mode: Record<string, string> = {
  file: "离线包",
  manual: "手动调取",
  auto: "自动上报",
  live: "实时",
  local: "本机",
};
function state(d: Device, now: number) {
  if (d.source !== "lan") return mode[d.source];
  if (d.expires <= now) return "已失效";
  if (!d.online) return "离线";
  if (d.liveUntil > now) return "实时中";
  return "在线";
}
async function send(diagnostic: Record<string, unknown>): Promise<View> {
  const res = await fetch("/api", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ space: "local", diagnostic }),
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error || "连接中断，请刷新调试台");
  return data;
}
function diagnosticLabel(e: Item) {
  return (
    areas[e.area] +
    " · " +
    (e.kind === "other" ? "其他调用" : e.kind === "fault" ? "错误" : e.kind === "warn" ? "警告" : e.kind)
  );
}
export function DiagnosticPanel({
  demo,
  open,
  device,
  track,
}: {
  demo: boolean;
  open: () => void;
  device: string;
  track: (id: string) => void;
}) {
  const [v, set] = useState<View>(),
    [selected, select] = useState(device),
    [ip, choose] = useState(""),
    [busy, wait] = useState(""),
    [err, fail] = useState(""),
    [notice, say] = useState("");
  const [minutes, range] = useState(30),
    [scope, limit] = useState<Area[]>([]),
    [detail, steps] = useState(true);
  const [report, show] = useState(""),
    [onlyErrors, filter] = useState(false),
    [area, focus] = useState(""),
    [answer, result] = useState("");
  const [count, more] = useState(60);
  const seq = useRef(0),
    file = useRef<HTMLInputElement>(null);
  const d = v?.devices.find((x) => x.id === (selected || v.selected));
  const lane = d?.source === "lan";
  const allowed = d?.modules ?? modules;
  const subset = (scope.length ? scope : allowed).filter((k) => allowed.includes(k));
  const chosen = v?.reports.find((r) => r.id === report);
  const events = v?.events.filter((e) => !area || e.area === area) ?? [];
  const failures = events.filter((e) => e.state === "failed");
  const lines = onlyErrors ? failures : events;
  const first = failures[0];
  function clear(id: string) {
    select(id);
    limit([]);
    show("");
    filter(false);
    focus("");
    more(60);
    result("");
    say("");
    fail("");
  }
  async function act(op: string, extra: Record<string, unknown> = {}) {
    const n = ++seq.current;
    if (op !== "state") {
      wait(op);
      fail("");
      say("");
    }
    try {
      const data = await send({
        op,
        id: selected || v?.selected,
        report,
        minutes,
        modules: subset,
        detail: !!d?.detail && detail,
        ...extra,
      });
      if (n !== seq.current) return;
      if (["local", "file", "remove"].includes(op)) {
        clear(data.selected);
        say(op === "remove" ? "已移除设备和本机记录" : "已载入 " + (data.reports[0]?.count ?? 0) + " 条记录");
      }
      if (op === "pull") {
        show("");
        filter(false);
        focus("");
        result("");
        say("请求已提交，收到后自动刷新");
      }
      if (op === "analyze") result(data.analysis || "");
      if (op === "state" && report && !data.reports.some((r) => r.id === report)) {
        show("");
        say("所选报告已移出最近列表，已返回全部记录");
      }
      if (op === "state" && selected && !data.devices.some((x) => x.id === selected)) clear(data.selected);
      if (op === "state" && d?.pending && !data.devices.find((x) => x.id === d.id)?.pending)
        say(data.reports.some((x) => x.id === d.pending?.id) ? "调取完成" : "请求已结束");
      if (!selected && data.selected) select(data.selected);
      set(data);
    } catch (e) {
      if (n === seq.current) fail((e as Error).message);
    } finally {
      if (n === seq.current && op !== "state") wait("");
    }
  }
  const latest = useRef(act);
  latest.current = act;
  useEffect(() => {
    if (demo || busy) return;
    let live = true;
    void latest.current("state");
    const t = setInterval(() => {
      if (live && !document.hidden) void latest.current("state");
    }, 4000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [demo, selected, report, busy]);
  if (demo)
    return (
      <section className="rd">
        <div className="rd-card rd-bar">
          <div>
            <b>测试设备仅在本地工作区开放</b>
            <p>连接获得授权的同事电脑，或导入 LOOP 诊断包。</p>
          </div>
          <button onClick={open}>切换到本地工作区</button>
        </div>
      </section>
    );
  if (!v)
    return (
      <div role="status">
        {err || "正在读取测试设备…"}
        {err && <button onClick={() => act("state")}>重试</button>}
      </div>
    );
  const linked = !!v.listening,
    dead = !!d && d.expires <= v.now;
  const pending = d?.pending,
    live = !!d && d.liveUntil > v.now;
  const top = chosen ?? v.reports[0];
  const work = !!busy;
  const history = {
    local: "读取本机 LOOP",
    file: "导入诊断包",
    analyze: "Codex 正在分析",
    start: "正在准备接收服务",
  }[busy];
  return (
    <section className="rd" aria-label="局域网诊断">
      <div className="rd-card">
        <div className="rd-bar">
          <div>
            <b>
              局域网接收　<span className={linked ? "rd-mint" : ""}>{v.listening || "已关闭"}</span>
            </b>
            <p>
              {linked
                ? v.listening.startsWith("127.")
                  ? "仅本机可连接。在本机 LOOP 设置中填入上方地址。"
                  : v.advertised
                    ? "同事可在 LOOP 查找中心或填写地址"
                    : "请同事在 LOOP 手动填写上面的地址"
                : "仅开启后接收配对和上报。调试台页面始终只在本机开放。"}
            </p>
          </div>
          <div className="rd-flow">
            {linked ? (
              <>
                <button
                  disabled={work}
                  onClick={() => {
                    if (confirm("停止接收所有设备的诊断记录？重新开启后已授权设备会自动重连。")) act("stop");
                  }}
                >
                  停止接收
                </button>
                <button className="primary" disabled={work} onClick={() => act("invite")}>
                  {v.invite ? "换一个配对码" : "生成配对码"}
                </button>
              </>
            ) : (
              <>
                <select
                  aria-label="接收网卡"
                  disabled={work}
                  value={ip || v.ips[0] || ""}
                  onChange={(e) => choose(e.target.value)}
                >
                  {!v.ips.length && <option value="">没有局域网地址</option>}
                  {v.ips.map((x) => (
                    <option key={x} value={x}>
                      {x === "127.0.0.1" ? "仅本机 · 127.0.0.1" : x}
                    </option>
                  ))}
                </select>
                <button
                  className="primary"
                  disabled={work || !v.ips.length}
                  onClick={() => act("start", { ip: ip || v.ips[0] })}
                >
                  开启接收
                </button>
              </>
            )}
          </div>
        </div>
        {v.invite && (
          <div className="rd-invite">
            <strong>一次性配对码 · {time(v.until!)} 到期</strong>
            <p>配套接收地址　<code>{v.listening}</code>　{v.listening.startsWith("127.") ? "在同一台电脑手动填写此地址，无需查找中心。" : "请使用这个局域网地址，其他调试台生成的配对码无法通用。"}</p>
            <p>
              {v.listening.startsWith("127.") ? "仅供本机 LOOP 使用。" : "私下发给同事。"}打开「设置 → 常用设置 →
              内部测试与诊断」，核对接收地址和授权范围。
            </p>
            <div className="rd-flow">
              <input readOnly aria-label="配对码" value={v.invite} onFocus={(e) => e.target.select()} />
              <button
                onClick={() =>
                  navigator.clipboard.writeText(v.invite!).then(
                    () => say("已复制配对码"),
                    () => fail("复制失败，请选中配对码手动复制"),
                  )
                }
              >
                复制
              </button>
              <button disabled={work} onClick={() => act("cancel")}>
                撤销配对码
              </button>
            </div>
          </div>
        )}
      </div>
      <div className="rd-bar">
        <h2>
          测试设备 <small>{v.devices.filter((x) => x.online).length} 台在线 · 记录保留 7 天</small>
        </h2>
        <div className="rd-flow">
          <select aria-label="调取时段" value={minutes} disabled={work} onChange={(e) => range(+e.target.value)}>
            {[15, 30, 60, 360, 1440].map((n) => (
              <option value={n} key={n}>
                最近 {n < 60 ? n + " 分钟" : n / 60 + " 小时"}
              </option>
            ))}
          </select>
          <button disabled={work} onClick={() => act("local", { modules, detail: true })}>
            读取本机
          </button>
          <input
            type="file"
            ref={file}
            hidden
            accept=".jsonl"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (!f) return;
              if (f.size > 180000) return fail("文件过大，请使用 LOOP 导出的 JSONL 诊断包");
              try {
                await act("file", { file: await f.text() });
              } catch {
                fail("文件读取失败，请重新选择");
              }
            }}
          />
          <button disabled={work} onClick={() => file.current?.click()}>
            导入诊断包
          </button>
        </div>
      </div>
      {err && (
        <p role="alert" className="rd-error">
          {err}{" "}
          <button className="link" onClick={() => fail("")}>
            关闭
          </button>
        </p>
      )}
      <p role="status">{work ? history || "处理中…" : notice}</p>
      {!!v.findings.length && (
        <div className="rd-card">
          <b>多台设备出现相同异常 · 近 24 小时</b>
          {v.findings.map((r) => (
            <p key={r.label}>
              {r.label}　{r.devices} 台 · {r.count} 次
            </p>
          ))}
        </div>
      )}
      {!d ? (
        <div className="rd-card rd-empty">
          <b>还没有诊断记录</b>
          <p>同事配对后会出现在这里。没有可用网络时，可以直接导入对方导出的 JSONL 诊断包。</p>
        </div>
      ) : (
        <div className="rd-layout">
          <div>
            <div className="rd-card">
              <div className="rd-bar">
                <b>设备与来源</b>
                <small>近 24 小时错误</small>
              </div>
              {v.devices.map((x) => (
                <button
                  className="rd-device"
                  key={x.id}
                  aria-pressed={x.id === d.id}
                  disabled={work}
                  onClick={() => {
                    if (x.id !== d.id) {
                      clear(x.id);
                      set({ ...v, selected: x.id, events: [], reports: [], audit: [] });
                    }
                  }}
                >
                  <span>
                    <b>{x.alias}</b>
                    <small>
                      {x.os} · {x.version === "0.0.0" ? "版本未知" : x.version} · {state(x, v.now)}
                    </small>
                  </span>
                  <strong className={x.errors ? "rd-red" : ""}>{x.last ? x.errors : "—"}</strong>
                </button>
              ))}
            </div>
            <div className="rd-card">
              <b>{d.alias}</b>
              <small>
                {lane ? "最近连接" : "最近载入"} {time(d.last)}
              </small>
              {lane && (
                <>
                  <small>
                    授权至 {time(d.expires)}
                    <br />
                    可查起点 {time(d.since)}
                  </small>
                  <small>
                    自动上报{d.auto ? "已开" : "已关"} · Codex {d.ai ? "允许" : "未授权"}
                  </small>
                  <button onClick={() => track(d.id)}>查看实时追踪</button>
                  <div className="rd-pick">
                    {allowed.map((k) => (
                      <label key={k}>
                        <input
                          type="checkbox"
                          checked={subset.includes(k)}
                          disabled={work || !!pending || dead || (subset.length === 1 && subset.includes(k))}
                          onChange={() =>
                            limit(subset.includes(k) ? subset.filter((m) => m !== k) : [...subset, k])
                          }
                        />
                        {areas[k]}
                      </label>
                    ))}
                  </div>
                  <label>
                    <input
                      type="checkbox"
                      checked={d.detail && detail}
                      disabled={work || !!pending || dead || !d.detail}
                      onChange={() => steps(!detail)}
                    />
                    包含成功步骤{!d.detail && " · 未授权"}
                  </label>
                  <button
                    className="primary"
                    disabled={work || !!pending || dead || !linked}
                    onClick={() => act("pull")}
                  >
                    {pending ? "等待设备返回" : d.online ? "调取日志" : "排队调取"}
                  </button>
                  {pending && (
                    <small>
                      {time(pending.from)} 至 {time(pending.to)} · 等待最多 1 小时
                    </small>
                  )}
                  {live && <p>实时诊断将于 {time(d.liveUntil)} 结束</p>}
                  {pending || live ? (
                    <button disabled={work} onClick={() => act("end")}>
                      停止实时及待处理请求
                    </button>
                  ) : (
                    <button disabled={work || !d.live || !d.online || dead} onClick={() => act("live")}>
                      {d.live ? "实时诊断 10 分钟 · 全部已授权项" : "实时诊断未授权"}
                    </button>
                  )}
                </>
              )}
              <details>
                <summary>访问记录</summary>
                {v.audit.map((r, i) => (
                  <small key={i}>
                    {time(r.at)} · {r.note}
                  </small>
                ))}
              </details>
              <button
                className="danger"
                disabled={work}
                onClick={() => {
                  if (confirm("移除 " + d.alias + " 并删除调试台的诊断记录和配对信息？")) act("remove");
                }}
              >
                移除并清理记录
              </button>
            </div>
          </div>
          <div className="rd-card">
            <div className="rd-bar">
              <h2>{d.alias} · 诊断记录</h2>
              <select
                aria-label="报告时段"
                value={report}
                disabled={work}
                onChange={(e) => {
                  show(e.target.value);
                  result("");
                  filter(false);
                  more(60);
                  focus("");
                }}
              >
                <option value="">全部已收记录</option>
                {v.reports.map((r) => (
                  <option key={r.id} value={r.id}>
                    {mode[r.mode]} · {time(r.at)} · {r.count} 条
                  </option>
                ))}
              </select>
            </div>
            {top && (
              <small>
                {chosen ? "所选" : "最近"}报告　{time(top.head.from)} 至 {time(top.head.to)} ·{" "}
                {top.head.detail ? "包含执行步骤" : "仅异常"} ·{" "}
                {top.head.log ? "已读取程序日志" : "程序日志不可用"}
                {top.head.truncated ? " · 已截断，仅保留最近 500 条" : ""}
                {chosen && chosen.count !== events.length && !area ? " · 部分记录已过期或去重" : ""}
              </small>
            )}
            <div className="rd-flow">
              <select
                aria-label="筛选模块"
                value={area}
                disabled={work}
                onChange={(e) => {
                  focus(e.target.value);
                  result("");
                  more(60);
                }}
              >
                <option value="">全部模块</option>
                {modules.map((k) => (
                  <option value={k} key={k}>
                    {areas[k]}
                  </option>
                ))}
              </select>
              <button aria-pressed={onlyErrors} onClick={() => filter(!onlyErrors)}>
                仅失败 · {failures.length}
              </button>
              <button
                disabled={work || !events.length || (d.source !== "local" && (!d.ai || dead))}
                onClick={() => {
                  if (
                    confirm(
                      "将所选时段和模块的最近 " +
                        Math.min(events.length, 150) +
                        " 条脱敏事件（含成功步骤）交给本机 Codex 结合仓库源码分析？诊断记录和相关源码可能发送到模型服务。",
                    )
                  )
                    act("analyze", { modules: area ? [area] : modules });
                }}
              >
                交给 Codex 分析
              </button>
            </div>
            {d.source !== "local" && (!d.ai || dead) && (
              <small>Codex 分析未获有效授权，仍可查看本机分类和记录。</small>
            )}
            {first && (
              <div className="rd-invite">
                <b>
                  最近失败　{diagnosticLabel(first)} · {reasons[first.cause][0]}
                </b>
                <p>{reasons[first.cause][1] || "请结合前后步骤复核。"}</p>
                <small>依据为错误类别和时间，原因仍需验证。</small>
                <div className="iq-step">
                  <b>下一步</b>
                  <p>
                    点下方失败模块，核对报错前后的步骤。
                    {d.source === "local" || (d.ai && !dead)
                      ? "需要协助时点「交给 Codex 分析」，确认后发送所选范围的脱敏记录。"
                      : "当前仅可在本机排查，请核对参数和授权。"}
                    修正后用相同任务复测，再比对新记录。
                  </p>
                  {lane && <button onClick={() => track(d.id)}>去实时追踪复测</button>}
                </div>
                {modules
                  .filter((k) => failures.some((e) => e.area === k))
                  .map((k) => {
                    const n = failures.filter((e) => e.area === k).length;
                    return (
                      <button
                        key={k}
                        className="rd-chart"
                        disabled={work}
                        onClick={() => {
                          focus(k);
                          result("");
                          filter(true);
                        }}
                      >
                        <span>{areas[k]}</span>
                        <i style={{ width: (n * 100) / failures.length + "%" }} />
                        <span>
                          {n} / {failures.length}
                        </span>
                      </button>
                    );
                  })}
              </div>
            )}
            {answer && (
              <div className="rd-invite">
                <b>Codex 分析 · 仅供复核</b>
                <p>{answer}</p>
              </div>
            )}
            {v.more && <small>已显示最近 5,000 条。可选择报告时段缩小范围。</small>}
            {!lines.length ? (
              <p>{v.reports.length ? "此范围无匹配事件。" : "尚未收到报告。请调取日志，或等待设备自动上报。"}</p>
            ) : (
              <>
                <small>按时间倒序 · {lines.length} 条 · 同一执行通道的编号可用于核对步骤</small>
                {lines.slice(0, count).map((e, i) => (
                  <div className="rd-event" key={i}>
                    <small>
                      {time(e.at)}
                      <br /> {e.version === "0.0.0" ? "" : e.version}
                    </small>
                    <strong className={e.state === "failed" ? "rd-red" : e.state === "done" ? "rd-mint" : ""}>
                      {states[e.state]}
                    </strong>
                    <span>
                      {diagnosticLabel(e)} {e.ref ? "#" + e.ref : ""}
                      {e.cause !== "none" && <small>{reasons[e.cause][0]}</small>}
                    </span>
                    <small>{e.ms === null ? "—" : e.ms + " ms"}</small>
                  </div>
                ))}
                {lines.length > count && <button onClick={() => more(count + 60)}>显示更多</button>}
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
