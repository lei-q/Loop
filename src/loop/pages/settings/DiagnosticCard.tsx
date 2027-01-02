import { useEffect, useState, useRef } from "react";
import { invoke, tauriTransport, getTransport } from "../../transport";
import { areas, modules, type Policy, type Area } from "../../../../shared/diagnostic-model";
import { Toggle } from "../../ui/kit";
import { Dropdown } from "../../ui/Dropdown";
import "./diagnostic.css";
import { UserError } from "../../ui/developerMode";

type Status = {
  grant?: { alias: string; address: string; expires: number; since: number; policy: Policy };
  message: string;
  last: number;
  live: number;
  tracking?: number;
  audit: { at: number; note: string }[];
};
const call = <T,>(input: unknown) => invoke<T>("loop_diagnostic", { input });
const date = (time: number) => new Date(time).toLocaleString();
const flags: [keyof Pick<Policy, "detail" | "auto" | "live" | "ai">, string][] = [
  ["detail", "允许查看成功步骤和执行耗时"],
  ["auto", "自动发送新出现的错误和警告"],
  ["live", "允许每次最多 10 分钟的实时诊断"],
  ["ai", "允许接收方将选定的诊断记录交给 Codex 分析"],
];

export function DiagnosticCard() {
  const desktop = getTransport() === tauriTransport;
  const [status, setStatus] = useState<Status>();
  const [open, setOpen] = useState(false),
    [offline, setOffline] = useState(false);
  const [alias, setAlias] = useState(""),
    [address, setAddress] = useState(""),
    [invite, setInvite] = useState("");
  const [centers, setCenters] = useState<{ address: string; pin: string }[]>([]);
  const pin = invite.trim().split(".")[1];
  const selected = centers.filter(c => c.address === address.trim());
  const mismatch = !!pin && selected.length > 0 && !selected.some(c => c.pin === pin);
  const changeAddress = (value: string) => {
    setAddress(value);
    fail("");
    say("");
  };
  const [days, setDays] = useState(1),
    [history, setHistory] = useState(30);
  const [policy, setPolicy] = useState<Policy>({ modules, auto: false, detail: false, ai: false, live: false });
  const [busy, setBusy] = useState(""),
    [message, say] = useState(""),
    [error, fail] = useState("");
  const seq = useRef(0);
  useEffect(() => {
    if (!desktop || busy) return;
    let active = true;
    const read = async () => {
      const n = ++seq.current;
      try {
        const s = await call<Status>({ op: "state" });
        if (active && n === seq.current) setStatus(s);
      } catch (e) {
        if (active) fail(String(e));
      }
    };
    void read();
    const t = setInterval(read, 5000);
    return () => {
      active = false;
      clearInterval(t);
    };
  }, [desktop, busy]);
  if (!desktop) return null;
  const g = status?.grant;
  const allowed = policy.modules;
  function toggle(area: Area) {
    setPolicy({
      ...policy,
      level: undefined,
      modules: allowed.includes(area) ? allowed.filter((m) => m !== area) : [...allowed, area],
    });
  }
  const period = history ? (history === 30 ? "最近 30 分钟" : "最近 24 小时") : "从授权开始";
  async function act(op: string) {
    if (busy || (op === "pair" && mismatch)) return;
    const tracking =
      policy.level === "deep"
        ? "深度调试，含用户输入、回复、提示词、上下文和工具摘要的脱敏片段，可能仍有敏感信息"
        : policy.level === "trace"
          ? "实时追踪，含工具和技能标识、版本及调用关系"
          : "";
    const summary =
      allowed.map((m) => areas[m]).join("、") +
      "\n" +
      flags
        .filter(([k]) => policy[k] && (!offline || k === "ai" || k === "detail"))
        .map(([, label]) => label)
        .join(" · ");
    if (
      op === "pair" &&
      !confirm(
        "授权给 " +
          address +
          "，有效期 " +
          days +
          " 天，可查看" +
          period +
          "及之后的数据。\n" +
          summary +
          (tracking ? "\n" + tracking + "，每次最长 10 分钟，授权期内可重复开启。" : "") +
          "\n请确认配对码来自你信任的同事。",
      )
    )
      return;
    if (op === "revoke" && !confirm("立即停止发送并解除配对？已送达的记录仍按接收端保留期限清理。")) return;
    if (op === "export" && !confirm("导出" + period + "的脱敏诊断包？\n" + summary + "\n请仅分享给可信的接收方。"))
      return;
    setBusy(op);
    say("");
    fail("");
    try {
      if (op === "discover") {
        const found = await call<typeof centers>({ op });
        setCenters(found);
        const match = found.find(c => c.pin === pin);
        if (match) changeAddress(match.address);
        else if (pin) say("未发现与配对码匹配的局域网中心。仅本机模式不广播地址，请核对调试台的接收地址。");
        else say(found.length ? "请粘贴配对码，或手动选择对应的接收地址。" : "没有发现诊断中心，请按调试台显示的地址填写。");
      } else if (op === "export") {
        const out = await call<{ count: number; cancelled?: boolean }>({
          op,
          minutes: history,
          policy: { ...policy, auto: false, live: false, level: undefined },
        });
        say(out.cancelled ? "已取消导出" : "已保存 " + out.count + " 条诊断记录，文件需自行保管。");
      } else {
        const s = await call<Status>({
          op,
          data: { alias: alias.trim(), address: address.trim(), invite: invite.trim(), history, days, policy },
        });
        setStatus(s);
        setInvite("");
        setCenters([]);
        setOpen(false);
        if (op === "revoke") {
          setAddress("");
          setPolicy({ modules, auto: false, detail: false, live: false, ai: false });
        }
      }
    } catch (e) {
      fail(String(e));
    } finally {
      setBusy("");
    }
  }
  return (
    <section className="card set-card ld" aria-label="内部测试与诊断">
      <div className="row2">
        <h3 className="h4">内部测试与诊断</h3>
        <span className="sp" />
        <small role="status">
          {busy
            ? "处理中…"
            : g
              ? (status?.tracking ?? 0) > Date.now()
                ? "正在追踪任务 · " + date(status!.tracking!) + " 结束"
                : status!.live > Date.now()
                  ? "实时诊断中"
                  : status?.message
              : status?.message || (status ? "未授权" : "正在读取…")}
        </small>
      </div>
      {g ? (
        <div className="ld-grant">
          <b>
            {g.alias} · {g.address}
          </b>
          <small>
            有效至 {date(g.expires)} · 最早可查 {date(g.since)}
          </small>
          <small>
            {g.policy.modules.map((k) => areas[k]).join("、")} · {g.policy.detail ? "包含执行步骤" : "仅异常"}
          </small>
          <small>
            自动上报{g.policy.auto ? "已开" : "已关"} · 实时诊断{g.policy.live ? "可用" : "未授权"} · Codex{" "}
            {g.policy.ai ? "允许分析" : "未授权"}
          </small>
          <small>
            任务追踪 ·{" "}
            {g.policy.level === "deep" ? "允许深度调试" : g.policy.level === "trace" ? "允许实时追踪" : "未授权"}
          </small>
          {!!status?.last && <small>最近连接 {date(status.last)}</small>}
          <button className="btn sm" disabled={!!busy} onClick={() => act("revoke")}>
            解除授权
          </button>
        </div>
      ) : (
        <small>仅在你配对后允许指定的局域网诊断中心调取记录。也可单独导出诊断包。</small>
      )}
      <div className="row2">
        {!g && (
          <button
            className="btn sm"
            disabled={!!busy || !status}
            onClick={() => {
              setOpen(!open || offline);
              setOffline(false);
              say("");
              fail("");
            }}
          >
            {open && !offline ? "取消配对" : "连接诊断中心"}
          </button>
        )}
        <button
          className="btn sm gh"
          disabled={!!busy || !status}
          onClick={() => {
            setOpen(!open || !offline);
            setOffline(true);
            if (!history) setHistory(30);
            say("");
            fail("");
          }}
        >
          {open && offline ? "收起导出" : "导出诊断包"}
        </button>
      </div>
      {open && (offline || !g) && (
        <fieldset disabled={!!busy}>
          {!offline && (
            <>
              <label>
                一次性配对码
                <input
                  type="password"
                  autoComplete="off"
                  value={invite}
                  onChange={(e) => {
                    const next = e.target.value;
                    setInvite(next);
                    const match = centers.find(c => c.pin === next.trim().split(".")[1]);
                    if (match) setAddress(match.address);
                    fail("");
                    say("");
                  }}
                  placeholder="粘贴调试台生成的配对码"
                />
              </label>
              <label>
                接收地址
                <div className="row2">
                  <input
                    value={address}
                    onChange={(e) => changeAddress(e.target.value)}
                    placeholder="192.168.1.100:17323"
                  />
                  <button type="button" className="btn sm" onClick={() => act("discover")}>
                    查找中心
                  </button>
                </div>
              </label>
              <div className="row2">
                <button type="button" className="btn sm" onClick={() => changeAddress("127.0.0.1:17323")}>使用本机地址</button>
                <small>仅当同一台电脑上的调试台显示「仅本机」时使用。局域网接收请填配对码旁的地址。</small>
              </div>
              {mismatch && <p role="alert" className="down">已选地址与配对码属于不同接收中心。请核对地址，或在对应调试台重新生成配对码。</p>}
              {!!centers.length && (
                <div className="row2">
                  {centers.map((c) => (
                    <button key={c.address + c.pin} className="btn sm" disabled={!!pin && pin !== c.pin} onClick={() => changeAddress(c.address)}>
                      {c.address} · {c.pin.slice(0, 8)}
                    </button>
                  ))}
                </div>
              )}
              <label>
                设备别名
                <input
                  maxLength={32}
                  value={alias}
                  onChange={(e) => setAlias(e.target.value)}
                  placeholder="例如 设计组 Mac"
                />
              </label>
              <div className="row2">
                授权期限
                <Dropdown
                  size="sm"
                  value={String(days)}
                  items={[1, 7].map((d) => ({ value: String(d), label: d + " 天" }))}
                  onChange={(v) => setDays(+v)}
                />
              </div>
            </>
          )}
          <div className="row2">
            {offline ? "导出时段" : "允许回溯"}
            <Dropdown
              size="sm"
              value={String(history)}
              items={[
                ...(offline ? [] : [{ value: "0", label: "从授权开始" }]),
                { value: "30", label: "最近 30 分钟" },
                { value: "1440", label: "最近 24 小时" },
              ]}
              onChange={(v) => setHistory(+v)}
            />
          </div>
          <div className="ld-choice">
            {modules.map((k) => (
              <label key={k}>
                <input type="checkbox" checked={allowed.includes(k)} onChange={() => toggle(k)} />
                {areas[k]}
              </label>
            ))}
          </div>
          {flags
            .filter(([k]) => !offline || k === "detail" || k === "ai")
            .map(([k, label]) => (
              <div className="row2" key={k}>
                {label}
                <span className="sp" />
                <Toggle
                  label={label}
                  on={policy[k]}
                  onChange={(v) =>
                    setPolicy({
                      ...policy,
                      [k]: v,
                      level: !v && (k === "detail" || k === "live") ? undefined : policy.level,
                    })
                  }
                />
              </div>
            ))}
          {!offline && (
            <>
              <div className="row2">
                任务追踪
                <Dropdown
                  size="sm"
                  value={policy.level ?? "off"}
                  items={[
                    { value: "off", label: "仅基础诊断" },
                    { value: "trace", label: "实时追踪" },
                    { value: "deep", label: "深度调试" },
                  ]}
                  onChange={(v) =>
                    setPolicy(
                      v === "off"
                        ? { ...policy, level: undefined }
                        : { ...policy, modules, live: true, detail: true, level: v as Policy["level"] },
                    )
                  }
                />
              </div>
              <small>
                开启追踪会勾选全部模块、成功步骤及实时诊断。允许接收方在授权期内多次查看新任务的技能、工具标识和执行链，每次最多
                10 分钟。取消任一必需项会关闭追踪。
              </small>
              {policy.level === "deep" && (
                <strong>
                  深度调试还会发送用户输入、回答、提示词、上下文和工具摘要的脱敏片段，仍可能包含私人内容。请仅用测试任务，记录保留
                  7 天。
                </strong>
              )}
            </>
          )}
          <small>
            基础诊断包含系统类型、LOOP 版本、时间、模块、事件编号和异常分类。每包最多 500
            条。排除对话正文、截图、记忆、原始报错、文件路径及密钥。调试台保留 7 天。允许 Codex
            时，所选记录可发送到接收方配置的模型服务。
          </small>
          <button
            className="btn sm pri"
            disabled={!allowed.length || (!offline && (mismatch || !alias.trim() || !address.trim() || !invite.trim()))}
            onClick={() => act(offline ? "export" : "pair")}
          >
            {offline ? "选择保存位置" : "确认授权并连接"}
          </button>
        </fieldset>
      )}
      {message && <small role="status">{message}</small>}
      {error && (
        <p role="alert" className="down">
          <UserError error={error} />
          {error.includes("接收中心身份与配对码不符") && "。请在生成配对码的调试台核对接收地址和端口。仅本机模式请点「使用本机地址」，无需查找中心。"}
        </p>
      )}
      {!!status?.audit.length && (
        <details>
          <summary>访问记录 · 最近 7 天</summary>
          {status.audit.map((r, i) => (
            <small key={i}>
              {date(r.at)} · {r.note}
            </small>
          ))}
        </details>
      )}
    </section>
  );
}
