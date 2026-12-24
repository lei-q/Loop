import { useEffect, useState } from "react";
import { ago, AccountView, DreamView, loop, Mem } from "../api";
import { Dropdown } from "./Dropdown";
import { References } from "./References";
import { Avatar, platformName } from "./Platform";
import { Sheet } from "./Sheet";

export const MEM_KIND: Record<string, string> = {
  preference: "偏好",
  fact: "关于你",
  lesson: "经验",
  rule: "规矩",
  audience: "观众",
  pattern: "规律",
};
export const MEM_SRC: Record<string, string> = { you: "你说的", data: "数据", loop: "Loop 学的" };

type Tab = "refs" | "account" | "user" | "pending" | "loop" | "dream" | "device";
const TABS: [Tab, string][] = [
  ["user", "关于我"],
  ["refs", "业务资料"],
  ["pending", "待确认"],
  ["loop", "Loop 的经验"],
  ["dream", "整理记录"],
  ["device", "手机与 App"],
];

const day = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

function Row({ m, toast, onChange }: { m: Mem; toast: (t: string, bad?: boolean) => void; onChange: () => void }) {
  const [edit, setEdit] = useState<string | null>(null);
  const [hist, setHist] = useState<{ at: number; by: string; op: string; reason: string }[] | null>(null);
  const run = async (f: () => Promise<unknown>, ok?: string) => {
    try {
      await f();
      if (ok) toast(ok);
      onChange();
    } catch (e) {
      toast(String(e), true);
    }
  };
  const BY: Record<string, string> = { you: "你", chat: "对话里", dream: "整理时", rule: "到期", loop: "Loop" };
  return (
    <div className="m">
      <span className="tag">
        {m.scope === "app" && m.subject ? `${m.subject} · ` : ""}
        {MEM_KIND[m.kind] ?? m.kind} · {MEM_SRC[m.source] ?? m.source}
      </span>
      <div>
        {edit === null ? (
          <span style={{ fontSize: 12.5 }}>{m.text}</span>
        ) : (
          <div className="row2">
            <input style={{ flex: 1 }} value={edit} onChange={(e) => setEdit(e.target.value)} autoFocus />
            <button
              className="btn sm pri"
              disabled={!edit.trim()}
              onClick={() => run(() => loop.memoryUpdate(m.id, edit.trim()), "改好了").then(() => setEdit(null))}
            >
              保存
            </button>
            <button className="btn sm gh" onClick={() => setEdit(null)}>
              取消
            </button>
          </div>
        )}
        <div className="dim" style={{ fontSize: 11, marginTop: 2 }}>
          {ago(m.updatedAt)}
          {m.validUntil ? ` · 到 ${day(m.validUntil)} 为止` : ""}
          {m.hits ? ` · 用过 ${m.hits} 次` : ""}
          {m.scope === "app" && (m.meta?.ok || m.meta?.fail)
            ? `（办成 ${m.meta.ok ?? 0}、没办成 ${m.meta.fail ?? 0}）`
            : ""}
          {m.meta?.evidence?.quote ? ` · 原话「${String(m.meta.evidence.quote).slice(0, 40)}」` : ""}
          {" · "}
          <a style={{ cursor: "pointer" }} onClick={async () => setHist(hist ? null : await loop.memoryHistory(m.id))}>
            {hist ? "收起" : "来历"}
          </a>
        </div>
        {hist && (
          <div className="dim" style={{ fontSize: 11, marginTop: 4 }}>
            {hist.map((h, i) => (
              <div key={i}>
                {ago(h.at)} · {BY[h.by] ?? h.by}
                {h.op === "add"
                  ? "记下"
                  : h.op === "update"
                    ? "改了"
                    : h.op === "status"
                      ? "改了状态"
                      : h.op === "restore"
                        ? "恢复"
                        : h.op}
                {h.reason ? `：${h.reason}` : ""}
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="row2">
        {m.status === "pending" ? (
          <>
            <button className="btn sm pri" onClick={() => run(() => loop.memoryConfirm(m.id), "记住了")}>
              对
            </button>
            <button className="btn sm gh" onClick={() => run(() => loop.memoryReject(m.id))}>
              不对
            </button>
          </>
        ) : (
          <>
            {edit === null && (
              <button className="btn sm gh" onClick={() => setEdit(m.text)}>
                改
              </button>
            )}
            <button
              className="btn sm gh"
              onClick={() => {
                if (confirm("删除这条记忆？")) void run(() => loop.deleteMemory(m.id));
              }}
            >
              删除
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function Dream({ toast, onChange }: { toast: (t: string, bad?: boolean) => void; onChange: () => void }) {
  const [d, setD] = useState<DreamView | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const load = () =>
    loop
      .dreamLatest()
      .then(setD)
      .catch(() => setD(null));
  useEffect(() => {
    load();
  }, []);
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
        每天夜里 Loop
        会整理一次记忆：合并重复的、按最近的对话更新过时的、把「下周」这类说法换成具体日期。你说过的话它不会直接改，只会在「今天」问你；每次整理都可以整批撤销。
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
              style={{ marginTop: 10 }}
              onClick={async () => {
                const n = await loop.dreamUndo(d.id);
                toast(`撤销了 ${n} 处改动`);
                load();
                onChange();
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
}: {
  onClose: () => void;
  toast: (msg: string, bad?: boolean) => void;
  start?: Tab;
  accounts: AccountView[];
  accountId?: string;
  seed?: string;
}) {
  const [tab, setTab] = useState<Tab>(start);
  const [owner, setOwner] = useState(accountId);
  const [list, setList] = useState<Mem[]>([]);
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState(start === "account" ? "rule" : "preference");
  const [editing, setEditing] = useState(!!seed);
  const [initialText, setInitialText] = useState(seed);
  const [error, setError] = useState("");
  const [version, reload] = useState(0);
  const load = () => reload((v) => v + 1);
  useEffect(() => {
    let active = true;
    loop
      .memories(["user", "account", "loop", "app", "phone"], ["active", "pending"])
      .then((rows) => {
        if (active) {
          setList(rows);
          setError("");
        }
      })
      .catch((e) => {
        if (active) setError(String(e));
      });
    return () => {
      active = false;
    };
  }, [version]);
  const current = accounts.find((a) => a.id === owner);
  const count = (id?: string) =>
    list.filter((m) => m.scope === "account" && m.accountId === id && m.status === "active").length;
  const pending = list.filter((m) => m.status === "pending");
  const visible = list
    .filter((m) => {
      if (tab === "pending") return m.status === "pending";
      if (m.status !== "active") return false;
      if (tab === "account") return m.accountId === owner && m.scope === "account";
      if (tab === "device") return m.scope === "app" || m.scope === "phone";
      return m.scope === tab;
    })
    .filter((m) => m.text.toLowerCase().includes(query.trim().toLowerCase()));
  const discard = () => !(editing || text.trim()) || confirm("放弃未保存的内容？");
  const change = (next: Tab, id?: string) => {
    if (!discard()) return;
    setInitialText(undefined);
    setTab(next);
    setOwner(id);
    setEditing(false);
    setQuery("");
    setText("");
    setKind(next === "account" ? "rule" : "preference");
  };
  const add = async () => {
    try {
      if (tab === "account" && current) await loop.addMemory(current.id, kind, text.trim());
      else if (tab === "user") await loop.memoryAdd("user", kind, text.trim());
      else return;
      setText("");
      load();
      toast(current ? "已记到 " + current.handle : "已记下");
    } catch (e) {
      toast(String(e), true);
    }
  };
  const tip: Partial<Record<Tab, string>> = {
    user: "这里的偏好用于 Loop 和你协作。对外发言时，各账号使用自己的人设。",
    loop: "Loop 从工作中学到的通用做法。",
    device: "按手机或应用积累的操作经验。",
    pending: "确认后，Loop 才会在对应的范围使用这些记忆。",
    account: "人设可以主动关联，日常经验和受众偏好仅归这个账号。",
  };
  return (
    <Sheet
      icon="database"
      title="记忆"
      width={920}
      onClose={() => {
        if (discard()) onClose();
      }}
    >
      <div className="memory-center">
        <div className="memory-nav">
          {TABS.map(([k, l]) => (
            <button key={k} className={tab === k ? "on" : ""} onClick={() => change(k)}>
              <span>{l}</span>
              {k === "pending" && pending.length > 0 && <small>{pending.length}</small>}
            </button>
          ))}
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
              <small>{count(a.id)}</small>
            </button>
          ))}
        </div>
        <div className="memory-content">
          {error && (
            <div className="ref-error" role="alert">
              {error}
            </div>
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
            <Dream toast={toast} onChange={load} />
          ) : (
            <>
              <div className="row2">
                <h3>
                  {current
                    ? current.handle + " · " + platformName(current.platform)
                    : TABS.find((t) => t[0] === tab)?.[1]}
                </h3>
                <span className="sp" />
                {current && (
                  <button className="btn sm" onClick={() => change("refs", current.id)}>
                    业务资料
                  </button>
                )}
              </div>
              <p className="dim">{tip[tab]}</p>
              {(tab === "user" || current) && (
                <div className="row2">
                  <Dropdown
                    size="sm"
                    value={kind}
                    onChange={setKind}
                    items={
                      current
                        ? [
                            { value: "rule", label: "规矩" },
                            { value: "audience", label: "观众" },
                            { value: "lesson", label: "教训" },
                            { value: "pattern", label: "规律" },
                          ]
                        : [
                            { value: "preference", label: "偏好" },
                            { value: "fact", label: "关于我" },
                          ]
                    }
                  />
                  <input
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    placeholder={current ? "只记到 " + current.handle : "例如，工作汇报先给结论"}
                  />
                  <button className="btn sm pri" disabled={!text.trim()} onClick={add}>
                    记下
                  </button>
                </div>
              )}
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="在当前范围内搜索记忆"
              />
              <div className="mem">
                {visible.map((m) => (
                  <div key={m.id}>
                    {tab === "pending" && (
                      <small>
                        {m.accountId
                          ? (accounts.find((a) => a.id === m.accountId)?.handle ?? "已移除的账号")
                          : m.scope === "user"
                            ? "关于我"
                            : "Loop 的经验"}
                      </small>
                    )}
                    <Row m={m} toast={toast} onChange={load} />
                  </div>
                ))}
                {!visible.length && !error && (
                  <div className="ref-empty">
                    {query ? "没有匹配的记忆" : tab === "pending" ? "没有待确认的记忆" : "还没有记忆"}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </Sheet>
  );
}
