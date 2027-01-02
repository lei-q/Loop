import { useEffect, useRef, useState } from "react";
import { ago, AccountView, AskView, DreamView, loop, Mem, MemoryPolicy } from "../api";
import { Dropdown } from "./Dropdown";
import { References } from "./References";
import { Avatar, platformName } from "./Platform";
import { Sheet } from "./Sheet";
import { Icon, type IconName } from "./icons";
import { Toggle } from "./kit";
import { UserError } from "./developerMode";

export const MEM_KIND: Record<string, string> = {
  preference: "偏好",
  fact: "个人背景",
  lesson: "经验",
  rule: "规则",
  audience: "受众",
  pattern: "规律",
  example: "回复示例",
};
export const MEM_SRC: Record<string, string> = { you: "你说的", data: "数据反馈", loop: "LOOP 学到的" };

const manage = { pending: "待确认", device: "手机与应用", dream: "整理记录", settings: "记忆设置" };
type Advanced = keyof typeof manage;
type Tab = "refs" | "account" | "user" | "loop" | Advanced;
const main: [Tab, string, IconName][] = [
  ["user", "关于我", "account"],
  ["refs", "业务资料", "folder"],
  ["loop", "工作经验", "skills"],
];
const management = Object.keys(manage) as Advanced[];
const personal = ["个人背景", "沟通偏好", "工作习惯", "长期要求"];
const work = ["有效做法", "经验教训", "已验证规律", "一般规律"];
const group = (m: Mem) => {
  if (m.scope === "user") {
    if (m.kind === "fact") return personal[0];
    if (/始终|必须|禁止|长期|每次都|不要再|一律|务必|永远|不得/.test(m.text)) return personal[3];
    if (/习惯|每天|每周|每月|上午|下午|晚上|工作日|定期|周[一二三四五六日]/.test(m.text)) return personal[2];
    return personal[1];
  }
  if (m.kind === "pattern")
    return m.meta?.via === "experiment" && m.meta.verdict === "keep" && !m.meta.corrected ? work[2] : "一般规律";
  if (m.kind === "lesson")
    return m.scope === "account" || /失败|避免|不要|踩坑|教训|停止|不适合/.test(m.text) ? work[1] : work[0];
  return MEM_KIND[m.kind] ?? m.kind;
};
const source = (m: Mem) =>
  m.meta?.corrected
    ? "你已修改"
    : m.meta?.via === "experiment"
      ? "账号试验"
      : m.meta?.via === "observation"
        ? "多次选择"
        : m.meta?.via === "dream"
          ? "记忆整理"
          : m.meta?.via === "chat"
            ? "来自对话"
            : (MEM_SRC[m.source] ?? m.source);
function explanation(m: Mem) {
  if (m.meta?.corrected) return "已按你修改后的内容保存。";
  if (m.meta?.review) return "涉及重要事项，请核对。确认记忆不会授予操作权限。";
  if (m.meta?.tainted) return "当时读过网页、屏幕或附件，请核对是否符合你的意思。";
  if (m.meta?.via === "observation") return "最近 " + m.meta.decisions + " 次在相同场景做出了相同选择。";
  if (m.meta?.via === "experiment")
    return "该账号的试验已记录为「" + (m.meta.verdict === "keep" ? "保留" : "停止") + "」。";
  return (
    (typeof m.meta?.why === "string" && m.meta.why) ||
    (m.meta?.evidence?.quote ? "来自你的原话「" + String(m.meta.evidence.quote).slice(0, 100) + "」" : "")
  );
}

type Toast = (msg: string, bad?: boolean) => void;
function Policy() {
  const [value, setValue] = useState<MemoryPolicy>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(next?: MemoryPolicy) {
    setBusy(true);
    try {
      setValue(await loop.memoryPolicy(next));
      setError("");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void save();
  }, []);
  const settings: [keyof MemoryPolicy, string, string][] = [
    [
      "preferences",
      "自动记住稳定偏好",
      "在三个独立的普通对话里连续明确选择相同的汇报格式、语言或语气时，自动记住。关闭后需先确认。",
    ],
    [
      "experiments",
      "自动记录账号试验结论",
      "保留或停止试验时，将普通结论记入对应账号。关闭后仍可在试验里手动保存。",
    ],
  ];
  return (
    <div className="mc-policy">
      {settings.map(([key, label, note]) => (
        <div key={key}>
          <div>
            <b>{label}</b>
            <p>{note}</p>
          </div>
          <Toggle
            label={label}
            disabled={!value || busy}
            on={!!value?.[key]}
            onChange={(v) => value && save({ ...value, [key]: v })}
          />
        </div>
      ))}
      {error && (
        <p className="ref-error" role="alert">
          <UserError error={error} />{" "}
          <button className="btn sm" onClick={() => save()}>
            重试
          </button>
        </p>
      )}
      <p>设置仅影响之后的自动保存。你仍可主动添加、修改或忘记记忆。体验统计不包含记忆正文。</p>
    </div>
  );
}

function Row({
  m,
  scope,
  proposal,
  pending,
  toast,
  onChange,
  editing,
  locked,
}: {
  m: Mem;
  scope: string;
  proposal?: AskView;
  pending: boolean;
  locked: boolean;
  toast: Toast;
  onChange: () => void;
  editing: (v: boolean) => void;
}) {
  const [edit, setEdit] = useState<string | null>(null);
  const [hist, setHist] = useState<Awaited<ReturnType<typeof loop.memoryHistory>> | null>(null);
  const [busy, setBusy] = useState(false);
  const explain = explanation(m);
  const update = (v: string | null) => {
    setEdit(v);
    editing(v !== null);
  };
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      update(null);
      setHist(null);
      toast(ok);
      onChange();
    } catch (e) {
      toast(String(e), true);
    } finally {
      setBusy(false);
    }
  };
  const by: Record<string, string> = { you: "你", chat: "对话", dream: "整理", rule: "系统", loop: "LOOP" };
  const op: Record<string, string> = {
    add: "记下",
    delete: "忘记",
    update: "修改",
    status: "变更状态",
    restore: "恢复",
  };
  return (
    <article className="mc-row">
      <div className="mc-meta">
        <span>{scope}</span>
        <span>{source(m)}</span>
        <time>{ago(m.updatedAt)}</time>
        {m.validUntil && <span>有效至 {new Date(m.validUntil).toLocaleDateString()}</span>}
        {m.meta?.automatic && !m.meta?.corrected && <span>自动记下</span>}
        {m.hits > 0 && <span>用过 {m.hits} 次</span>}
        {m.scope === "app" && (m.meta?.ok || m.meta?.fail) ? (
          <span>
            成功 {m.meta.ok ?? 0} · 失败 {m.meta.fail ?? 0}
          </span>
        ) : null}
      </div>
      {edit === null ? (
        <p className="mc-text">{m.text}</p>
      ) : (
        <textarea
          aria-label="修改记忆"
          rows={3}
          value={edit}
          onChange={(e) => setEdit(e.target.value)}
          autoFocus
        />
      )}
      {proposal ? (
        <div className="mc-note">
          <b>{proposal.title}</b>
          <p>{proposal.body}</p>
        </div>
      ) : (
        explain && <small>{explain}</small>
      )}
      <div className="mc-actions">
        <button
          className="mc-link"
          aria-expanded={!!hist}
          onClick={async () => {
            try {
              setHist(hist ? null : await loop.memoryHistory(m.id));
            } catch (e) {
              toast(String(e), true);
            }
          }}
        >
          <Icon name="clock" size={13} />
          {hist ? "收起记录" : "查看来历"}
        </button>
        <span className="sp" />
        {pending ? (
          <>
            <button
              className="btn gh sm"
              disabled={busy}
              onClick={() => run(() => loop.memoryReject(m.id), "已忽略建议")}
            >
              {proposal ? "维持原样" : "不记住"}
            </button>
            <button
              className="btn sm pri"
              disabled={busy}
              onClick={() => run(() => loop.memoryConfirm(m.id), "已确认")}
            >
              {proposal ? "同意调整" : "确认记住"}
            </button>
          </>
        ) : edit === null ? (
          <>
            {m.kind !== "example" && (
              <button className="btn gh sm" disabled={locked || busy} onClick={() => update(m.text)}>
                修改
              </button>
            )}
            <button
              className="btn gh sm"
              disabled={locked || busy}
              onClick={() => {
                if (confirm("忘记这条记忆？今后将不再引用。历史对话和已有记录会保留。"))
                  void run(() => loop.deleteMemory(m.id), "已忘记这条记忆");
              }}
            >
              忘记
            </button>
          </>
        ) : (
          <>
            <button className="btn gh sm" disabled={busy} onClick={() => update(null)}>
              取消
            </button>
            <button
              className="btn sm pri"
              disabled={!edit.trim() || busy}
              onClick={() => run(() => loop.memoryUpdate(m.id, edit.trim()), "已修改")}
            >
              保存
            </button>
          </>
        )}
      </div>
      {hist && (
        <div className="mc-history">
          {!hist.length
            ? "暂无更多记录"
            : hist.map((h, i) => (
                <p key={i}>
                  {ago(h.at)} · {by[h.by] ?? h.by} · {op[h.op] ?? h.op} {h.reason}
                </p>
              ))}
        </div>
      )}
    </article>
  );
}
function Dream({ toast, onChange }: { toast: (t: string, bad?: boolean) => void; onChange: () => void }) {
  const [d, setD] = useState<DreamView | null | undefined>(undefined);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () =>
    loop
      .dreamLatest()
      .then((value) => {
        setD(value);
        setFailure("");
      })
      .catch((e) => setFailure(String(e)));
  useEffect(() => {
    load();
  }, []);
  if (failure)
    return (
      <div role="alert" className="ref-error">
        {failure}{" "}
        <button className="btn sm" onClick={load}>
          重试
        </button>
      </div>
    );
  if (d === undefined) return <div className="dim">…</div>;
  const s = d?.stats;
  const parts = s
    ? [
        s.merged && `合并 ${s.merged}`,
        s.updated && `更新 ${s.updated}`,
        s.retired && `不再用 ${s.retired}`,
        s.added && `新增 ${s.added}`,
        s.expired && `到期 ${s.expired}`,
        s.dropped && `没确认的猜测 ${s.dropped}`,
        s.archived && `很久没用 ${s.archived}`,
        s.asked && `${s.asked} 条问你`,
      ].filter(Boolean)
    : [];
  const OP: Record<string, string> = {
    add: "新增",
    update: "改成",
    status: "改了状态",
    delete: "删除",
    restore: "恢复",
  };
  return (
    <div>
      <div className="dim" style={{ fontSize: 12, marginBottom: 10 }}>
        LOOP
        在夜间整理重复或过时的记忆。你明确说过的内容需要确认才会调整，可在「待确认」或「今天」核对。下方展示最近一次整理。
      </div>
      {d ? (
        <div className="card" style={{ padding: "12px 14px" }}>
          <div style={{ fontSize: 13 }}>
            {ago(d.at)}整理了一次{d.status === "failed" ? "（没整理完）" : ""}：
            {parts.length ? parts.join("、") : "没有要改的"}
            {d.costCny ? ` · ¥${d.costCny.toFixed(3)}` : ""}
          </div>
          {s?.note && (
            <div className="dim" style={{ fontSize: 12, marginTop: 4 }}>
              {s.note}
            </div>
          )}
          {d.changes.map((c, i) => (
            <div key={i} className="dim" style={{ fontSize: 12, marginTop: 6 }}>
              ·{" "}
              {c.op === "update"
                ? `「${c.before}」${OP[c.op]}「${c.after}」`
                : c.op === "add"
                  ? `新增「${c.after}」`
                  : `${OP[c.op] ?? c.op}「${c.before ?? c.after}」`}
              {c.reason ? ` —— ${c.reason}` : ""}
            </div>
          ))}
          {d.changes.length > 0 && (
            <button
              className="btn sm gh"
              disabled={busy}
              style={{ marginTop: 10 }}
              onClick={async () => {
                setBusy(true);
                try {
                  const n = await loop.dreamUndo(d.id);
                  toast(`撤销了 ${n} 处改动`);
                  load();
                  onChange();
                } catch (e) {
                  toast(String(e), true);
                } finally {
                  setBusy(false);
                }
              }}
            >
              撤销这次整理
            </button>
          )}
        </div>
      ) : (
        <div className="dim">还没整理过。</div>
      )}
      <button
        className="btn sm"
        style={{ marginTop: 12 }}
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await loop.dreamNow();
            toast("整理好了");
            load();
            onChange();
          } catch (e) {
            toast(String(e), true);
          }
          setBusy(false);
        }}
      >
        {busy ? "正在整理…" : "现在整理一次"}
      </button>
    </div>
  );
}

export function MemorySheet({
  onClose,
  toast,
  start = "user",
  accounts,
  accountId,
  seed,
  asks = [],
}: {
  onClose: () => void;
  toast: Toast;
  start?: Tab;
  accounts: AccountView[];
  accountId?: string;
  seed?: string;
  asks?: AskView[];
}) {
  const [tab, setTab] = useState<Tab>(start);
  const [owner, setOwner] = useState(accountId);
  const [list, setList] = useState<Mem[]>([]);
  const [loading, setLoading] = useState(true);
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const [kind, setKind] = useState(start === "account" ? "rule" : "preference");
  const [editing, setEditing] = useState(!!seed);
  const [writing, setWriting] = useState(false);
  const [initialText, setInitialText] = useState(seed);
  const [error, setError] = useState("");
  const [version, reload] = useState(0);
  const [pageKey, resetPage] = useState(0);
  const [expanded, expand] = useState(false);
  const [reviewed, mark] = useState<string[]>([]);
  const [updatedAsks, setUpdatedAsks] = useState<AskView[]>();
  useEffect(() => setUpdatedAsks(undefined), [asks]);
  const area = useRef<HTMLDivElement>(null);
  const load = () => reload((v) => v + 1);
  useEffect(() => {
    let active = true;
    loop
      .memories(["user", "account", "loop", "app", "phone"], ["active", "pending"])
      .then((rows) => {
        if (active) {
          setList(rows.sort((a, b) => b.updatedAt - a.updatedAt));
          setError("");
        }
      })
      .catch((e) => {
        if (active) setError(String(e));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [version]);
  const current = accounts.find((a) => a.id === owner);
  const managed = management.includes(tab as Advanced);
  const proposals = new Map(
    (updatedAsks ?? asks)
      .filter((a) => a.payload?.proposal && !reviewed.includes(a.id))
      .map((a) => [a.payload.memoryId, a]),
  );
  const pending = list.filter((m) => m.status === "pending" || proposals.has(m.id));
  const active = list.filter((m) => m.status === "active" && (!m.validUntil || m.validUntil > Date.now()));
  const scope = (m: Mem) => {
    if (m.scope === "account") {
      const a = accounts.find((a) => a.id === m.accountId);
      return a ? a.handle + " · " + platformName(a.platform) : "已移除的账号";
    }
    if (m.scope === "phone" || m.scope === "app") return m.subject || (m.scope === "app" ? "应用" : "手机");
    return m.scope === "user" ? "关于我" : "工作经验";
  };
  const accountRows = (id?: string) => active.filter((m) => m.scope === "account" && m.accountId === id);
  const base =
    tab === "pending"
      ? pending
      : tab === "account"
        ? accountRows(owner)
        : active.filter((m) =>
            tab === "device"
              ? ["app", "phone"].includes(m.scope)
              : tab === "loop"
                ? m.scope === "loop" ||
                  (m.scope === "account" &&
                    ["pattern", "lesson"].includes(m.kind) &&
                    accounts.some((a) => a.id === m.accountId))
                : m.scope === tab,
          );
  const recent = active
    .filter(
      (m) =>
        m.scope === "user" ||
        m.scope === "loop" ||
        (m.scope === "account" && m.kind !== "example" && accounts.some((a) => a.id === m.accountId)),
    )
    .slice(0, 4);
  const items = tab === "user" && filter === "最近更新" ? recent : base;
  const visible = items.filter(
    (m) =>
      (!filter || filter === "最近更新" || group(m) === filter) &&
      [m.text, scope(m), source(m), group(m)].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
  );
  const discard = () => !(editing || text.trim()) || confirm("放弃未保存的内容？");
  const change = (next: Tab, id?: string) => {
    if (!discard()) return;
    if (tab === next && id === owner && !editing && !text.trim()) return;
    resetPage((v) => v + 1);
    setInitialText(undefined);
    setTab(next);
    setOwner(id);
    setEditing(false);
    setQuery("");
    setFilter("");
    setText("");
    setKind(next === "account" ? "rule" : "preference");
    expand(false);
    area.current?.closest(".sbd")?.scrollTo(0, 0);
  };
  const add = async () => {
    if (writing || editing || !text.trim()) return;
    setWriting(true);
    try {
      if (tab === "account" && current) await loop.addMemory(current.id, kind, text.trim());
      else if (tab === "user") await loop.memoryAdd("user", kind, text.trim());
      else return;
      setText("");
      setQuery("");
      setFilter("");
      expand(false);
      load();
      toast(current ? "已记到 " + current.handle : "已记下");
    } catch (e) {
      toast(String(e), true);
    } finally {
      setWriting(false);
    }
  };
  const tips: Partial<Record<Tab, string>> = {
    user: "用于与你协作。账号对外发言使用各自的人设和记忆。",
    loop: "汇总个人工作方法和账号试验经验。标明账号的经验只用于该账号。",
    account: "仅供这个账号使用。即使共用人设，记忆和经营目标也各自独立。",
    pending: "核对新增或调整建议。确认只会改变记忆，不会授权执行操作。",
    device: "按手机或应用保存的操作经验，供相同场景参考。",
  };
  const title = current
    ? current.handle + " · " + platformName(current.platform)
    : tab === "user"
      ? "关于我"
      : tab === "loop"
        ? "工作经验"
        : "账号记忆";
  const categories = tab === "user" ? personal : tab === "loop" ? work : [];
  const filters = categories.length ? ["全部", ...categories, ...(tab === "user" ? ["最近更新"] : [])] : [];
  const columns = tab === "user" ? ["preference", "fact"] : ["rule", "audience", "lesson", "pattern"];
  const label = (k: string) => (k === "lesson" ? "教训" : (MEM_KIND[k] ?? k));
  const sections = categories.length && !filter ? [...new Set([...categories, ...visible.map(group)])] : [""];
  const navigation = (k: Tab, title: string, icon: IconName, count?: number) => (
    <button key={k} className={tab === k || (k === "pending" && managed) ? "on" : ""} onClick={() => change(k)}>
      <Icon name={icon} size={16} />
      <span>{title}</span>
      {!!count && <small>{count}</small>}
    </button>
  );
  return (
    <Sheet
      icon="database"
      title="记忆"
      width={960}
      onClose={() => {
        if (discard()) onClose();
      }}
    >
      <div className="memory-center" ref={area}>
        <div className="mc-picker">
          <Dropdown
            value={tab === "account" ? "account/" + owner : managed ? "pending" : tab}
            items={[
              ...main.map(([value, label]) => ({ value, label })),
              { value: "pending", label: "记忆管理", tag: pending.length ? pending.length + " 条待确认" : "" },
              ...accounts.map((a) => ({
                value: "account/" + a.id,
                label: a.handle + " · " + platformName(a.platform),
                note: a.phoneId,
                group: "账号记忆",
              })),
            ]}
            onChange={(value) =>
              value.startsWith("account/") ? change("account", value.slice(8)) : change(value as Tab)
            }
          />
        </div>
        <nav className="memory-nav" aria-label="记忆范围">
          {main.map(([k, title, icon]) => navigation(k, title, icon))}
          <small>账号记忆</small>
          {accounts.map((a) => (
            <button
              className={tab === "account" && owner === a.id ? "on" : ""}
              key={a.id}
              title={a.handle + " · " + platformName(a.platform) + " · " + a.phoneId}
              onClick={() => change("account", a.id)}
            >
              <Avatar a={a} size={21} />
              <span>{a.handle}</span>
              <small>{accountRows(a.id).length}</small>
            </button>
          ))}
          <div className="mc-divider" />
          {navigation("pending", "记忆管理", "settings", pending.length)}
        </nav>
        <div className="memory-content" key={pageKey}>
          {error && (
            <div className="ref-error" role="alert">
              <UserError error={error} />{" "}
              <button className="btn sm" onClick={load}>
                重试
              </button>
            </div>
          )}
          {managed && (
            <>
              <h3>记忆管理</h3>
              <div className="mc-tabs">
                {management.map((k) => (
                  <button key={k} aria-pressed={k === tab} onClick={() => change(k)}>
                    {manage[k]}
                    {k === "pending" && pending.length ? " · " + pending.length : ""}
                  </button>
                ))}
              </div>
            </>
          )}
          {tab === "refs" ? (
            <References
              key={owner ?? "all"}
              accounts={accounts}
              accountId={owner}
              seed={initialText}
              toast={toast}
              editing={setEditing}
            />
          ) : tab === "dream" ? (
            <Dream
              toast={toast}
              onChange={() => {
                load();
                loop
                  .today()
                  .then((data) => setUpdatedAsks(data.asks))
                  .catch((e) => toast(String(e), true));
              }}
            />
          ) : tab === "settings" ? (
            <Policy />
          ) : (
            <>
              {!managed && (
                <div className="row2">
                  <h3>{title}</h3>
                  <span className="sp" />
                  {current && (
                    <button className="btn sm" onClick={() => change("refs", current.id)}>
                      业务资料
                    </button>
                  )}
                  {tab === "user" && (
                    <button
                      className="btn sm pri"
                      disabled={editing}
                      onClick={() => {
                        if (!expanded || discard()) {
                          expand(!expanded);
                          setText("");
                        }
                      }}
                    >
                      <Icon name={expanded ? "close" : "plus"} size={14} />
                      {expanded ? "收起" : "添加记忆"}
                    </button>
                  )}
                </div>
              )}
              <p className="dim">{tips[tab]}</p>
              {((tab === "user" && expanded) || current) && (
                <form
                  className="mc-add"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void add();
                  }}
                >
                  <Dropdown
                    size="sm"
                    value={kind}
                    onChange={setKind}
                    items={columns.map((value) => ({ value, label: label(value) }))}
                  />
                  <input
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    placeholder={current ? "只记到 " + current.handle : "例如，工作汇报先给结论"}
                  />
                  <button className="btn sm pri" type="submit" disabled={editing || writing || !text.trim()}>
                    记下
                  </button>
                </form>
              )}
              {tab === "user" && !filter && !query && !!recent.length && (
                <div className="mc-recent">
                  <div>
                    <Icon name="clock" size={15} />
                    <b>最近更新</b>
                    <span className="sp" />
                    <button className="mc-link" disabled={editing} onClick={() => setFilter("最近更新")}>
                      查看记录 <Icon name="arrowRight" size={13} />
                    </button>
                  </div>
                  {recent.slice(0, 2).map((m) => (
                    <button
                      key={m.id}
                      disabled={editing}
                      title={m.text}
                      onClick={() => {
                        setFilter("最近更新");
                        setQuery(m.text);
                      }}
                    >
                      <span>{scope(m)}</span>
                      <span>{m.text}</span>
                      <time>{ago(m.updatedAt)}</time>
                    </button>
                  ))}
                </div>
              )}
              <div className="mc-search">
                <Icon name="search" size={15} />
                <input
                  type="search"
                  aria-label="搜索记忆"
                  disabled={editing}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索内容、来源或账号"
                />
              </div>
              {!!filters.length && (
                <div className="mc-tabs">
                  {filters.map((t) => (
                    <button
                      key={t}
                      disabled={editing}
                      aria-pressed={t === (filter || "全部")}
                      onClick={() => {
                        setFilter(t === "全部" ? "" : t);
                        setQuery("");
                      }}
                    >
                      {t}
                    </button>
                  ))}
                </div>
              )}
              {loading ? (
                <p>正在读取记忆…</p>
              ) : !visible.length && !error ? (
                <div className="ref-empty">
                  {query
                    ? "没有匹配的记忆"
                    : tab === "pending"
                      ? "没有需要你确认的记忆"
                      : tab === "user" && !filter
                        ? "告诉 LOOP 你的偏好，或点「添加记忆」主动记下。"
                        : tab === "loop"
                          ? "这里会显示工作经验和已保存的账号试验结论。"
                          : "这个范围还没有记忆"}
                </div>
              ) : (
                sections.map((section) => {
                  const rows = visible.filter((m) => !section || group(m) === section);
                  if (!rows.length) return null;
                  return (
                    <section className="mc-group" key={section}>
                      {section && (
                        <h4>
                          {section} <small>{rows.length}</small>
                        </h4>
                      )}
                      {rows.map((m) => (
                        <Row
                          key={m.id + ":" + m.updatedAt}
                          m={m}
                          scope={scope(m) + (section ? "" : " · " + group(m))}
                          pending={tab === "pending"}
                          proposal={tab === "pending" ? proposals.get(m.id) : undefined}
                          toast={toast}
                          locked={editing}
                          editing={setEditing}
                          onChange={() => {
                            if (filter === "最近更新") setQuery("");
                            const ask = proposals.get(m.id);
                            if (ask) mark((ids) => [...ids, ask.id]);
                            load();
                          }}
                        />
                      ))}
                    </section>
                  );
                })
              )}
            </>
          )}
        </div>
      </div>
    </Sheet>
  );
}
