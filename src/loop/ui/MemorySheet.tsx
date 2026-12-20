import { useEffect, useState } from "react";
import { ago, DreamView, loop, Mem } from "../api";
import { Dropdown } from "./Dropdown";
import { Sheet } from "./Sheet";

/** 「Loop 记得的」: what Loop remembers about the user and its own experience, its guesses
 * waiting for a yes, and what last night's tidy-up did. Account memories live on the account. */

export const MEM_KIND: Record<string, string> = { preference: "偏好", fact: "关于你", lesson: "经验", rule: "规矩", audience: "观众", pattern: "规律" };
export const MEM_SRC: Record<string, string> = { you: "你说的", data: "数据", loop: "Loop 学的" };

type Tab = "user" | "pending" | "loop" | "dream" | "device";
const TABS: [Tab, string][] = [["user", "关于你"], ["pending", "待确认"], ["loop", "Loop 的经验"], ["dream", "整理记录"], ["device", "手机与 App"]];

const day = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

function Row({ m, toast, onChange }: { m: Mem; toast: (t: string, bad?: boolean) => void; onChange: () => void }) {
  const [edit, setEdit] = useState<string | null>(null);
  const [hist, setHist] = useState<{ at: number; by: string; op: string; reason: string }[] | null>(null);
  const run = async (f: () => Promise<unknown>, ok?: string) => {
    try { await f(); if (ok) toast(ok); onChange(); } catch (e) { toast(String(e), true); }
  };
  const BY: Record<string, string> = { you: "你", chat: "对话里", dream: "整理时", rule: "到期", loop: "Loop" };
  return (
    <div className="m">
      <span className="tag">{m.scope === "app" && m.subject ? `${m.subject} · ` : ""}{MEM_KIND[m.kind] ?? m.kind} · {MEM_SRC[m.source] ?? m.source}</span>
      <div>
        {edit === null ? (
          <span style={{ fontSize: 12.5 }}>{m.text}</span>
        ) : (
          <div className="row2"><input style={{ flex: 1 }} value={edit} onChange={(e) => setEdit(e.target.value)} autoFocus />
            <button className="btn sm pri" disabled={!edit.trim()} onClick={() => run(() => loop.memoryUpdate(m.id, edit.trim()), "改好了").then(() => setEdit(null))}>保存</button>
            <button className="btn sm gh" onClick={() => setEdit(null)}>取消</button></div>
        )}
        <div className="dim" style={{ fontSize: 11, marginTop: 2 }}>
          {ago(m.updatedAt)}{m.validUntil ? ` · 到 ${day(m.validUntil)} 为止` : ""}{m.hits ? ` · 用过 ${m.hits} 次` : ""}
          {m.scope === "app" && (m.meta?.ok || m.meta?.fail) ? `（办成 ${m.meta.ok ?? 0}、没办成 ${m.meta.fail ?? 0}）` : ""}
          {m.meta?.evidence?.quote ? ` · 原话「${String(m.meta.evidence.quote).slice(0, 40)}」` : ""}
          {" · "}<a style={{ cursor: "pointer" }} onClick={async () => setHist(hist ? null : await loop.memoryHistory(m.id))}>{hist ? "收起" : "来历"}</a>
        </div>
        {hist && <div className="dim" style={{ fontSize: 11, marginTop: 4 }}>{hist.map((h, i) => <div key={i}>{ago(h.at)} · {BY[h.by] ?? h.by}{h.op === "add" ? "记下" : h.op === "update" ? "改了" : h.op === "status" ? "改了状态" : h.op === "restore" ? "恢复" : h.op}{h.reason ? `：${h.reason}` : ""}</div>)}</div>}
      </div>
      <div className="row2">
        {m.status === "pending" ? (
          <>
            <button className="btn sm pri" onClick={() => run(() => loop.memoryConfirm(m.id), "记住了")}>对</button>
            <button className="btn sm gh" onClick={() => run(() => loop.memoryReject(m.id))}>不对</button>
          </>
        ) : (
          <>
            {edit === null && <button className="btn sm gh" onClick={() => setEdit(m.text)}>改</button>}
            <button className="btn sm gh" onClick={() => run(() => loop.deleteMemory(m.id))}>删除</button>
          </>
        )}
      </div>
    </div>
  );
}

function Dream({ toast, onChange }: { toast: (t: string, bad?: boolean) => void; onChange: () => void }) {
  const [d, setD] = useState<DreamView | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const load = () => loop.dreamLatest().then(setD).catch(() => setD(null));
  useEffect(() => { load(); }, []);
  if (d === undefined) return <div className="dim">…</div>;
  const s = d?.stats;
  const parts = s ? [
    s.merged && `合并 ${s.merged}`, s.updated && `更新 ${s.updated}`, s.retired && `不再用 ${s.retired}`, s.added && `新增 ${s.added}`,
    s.expired && `到期 ${s.expired}`, s.dropped && `没确认的猜测 ${s.dropped}`, s.archived && `很久没用 ${s.archived}`, s.asked && `${s.asked} 条问你`,
  ].filter(Boolean) : [];
  const OP: Record<string, string> = { add: "新增", update: "改成", status: "改了状态", delete: "删除", restore: "恢复" };
  return (
    <div>
      <div className="dim" style={{ fontSize: 12, marginBottom: 10 }}>
        每天夜里 Loop 会整理一次记忆：合并重复的、按最近的对话更新过时的、把「下周」这类说法换成具体日期。你说过的话它不会直接改，只会在「今天」问你；每次整理都可以整批撤销。
      </div>
      {d ? (
        <div className="card" style={{ padding: "12px 14px" }}>
          <div style={{ fontSize: 13 }}>{ago(d.at)}整理了一次{d.status === "failed" ? "（没整理完）" : ""}：{parts.length ? parts.join("、") : "没有要改的"}{d.costCny ? ` · ¥${d.costCny.toFixed(3)}` : ""}</div>
          {s?.note && <div className="dim" style={{ fontSize: 12, marginTop: 4 }}>{s.note}</div>}
          {d.changes.map((c, i) => (
            <div key={i} className="dim" style={{ fontSize: 12, marginTop: 6 }}>
              · {c.op === "update" ? `「${c.before}」${OP[c.op]}「${c.after}」` : c.op === "add" ? `新增「${c.after}」` : `${OP[c.op] ?? c.op}「${c.before ?? c.after}」`}{c.reason ? ` —— ${c.reason}` : ""}
            </div>
          ))}
          {d.changes.length > 0 && <button className="btn sm gh" style={{ marginTop: 10 }} onClick={async () => { const n = await loop.dreamUndo(d.id); toast(`撤销了 ${n} 处改动`); load(); onChange(); }}>撤销这次整理</button>}
        </div>
      ) : <div className="dim">还没整理过。</div>}
      <button className="btn sm" style={{ marginTop: 12 }} disabled={busy} onClick={async () => {
        setBusy(true);
        try { await loop.dreamNow(); toast("整理好了"); load(); onChange(); } catch (e) { toast(String(e), true); }
        setBusy(false);
      }}>{busy ? "正在整理…" : "现在整理一次"}</button>
    </div>
  );
}

export function MemorySheet({ onClose, toast, start = "user" }: { onClose: () => void; toast: (t: string, bad?: boolean) => void; start?: Tab }) {
  const [tab, setTab] = useState<Tab>(start);
  const [list, setList] = useState<Mem[]>([]);
  const [text, setText] = useState("");
  const [kind, setKind] = useState("preference");
  const load = () => {
    const q: Record<Tab, [string[], string[]]> = { user: [["user"], ["active"]], pending: [["user", "loop"], ["pending"]], loop: [["loop"], ["active"]], dream: [[], []], device: [["phone", "app"], ["active"]] };
    const [sc, st] = q[tab];
    if (!sc.length) return setList([]);
    loop.memories(sc, st).then(setList).catch((e) => toast(String(e), true));
  };
  useEffect(load, [tab]);
  const empty: Record<Tab, string> = {
    user: "还没有。在对话里说「记住…」「我喜欢…」，或者在下面写一条。",
    pending: "没有等你确认的。Loop 从对话里看出你的习惯、或者整理时总结出做事的经验，都会先放在这里问你。",
    loop: "还没有。Loop 在手机上办事、整理记忆时学到的做法会记在这里。",
    dream: "",
    device: "还没有。Loop 每次在手机上办完事，会把用得上的 App 用法记在这里（某个功能在哪个页面、哪个按钮才算保存、会冒出什么弹窗），下次直接照着走。用了几次都没办成的会自动停用。",
  };
  return (
    <Sheet icon="account" title="Loop 记得的" sub="关于你的偏好和事实、它自己的经验。账号的记忆在账号的人设与记忆中。" width={760} onClose={onClose}>
      <div className="tabs" style={{ margin: "0 0 12px" }}>
        {TABS.map(([k, l]) => <button key={k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {tab === "dream" ? <Dream toast={toast} onChange={load} /> : (
        <div className="mem">
          {list.map((m) => <Row key={m.id} m={m} toast={toast} onChange={load} />)}
          {list.length === 0 && <div className="dim">{empty[tab]}</div>}
          {tab === "user" && (
            <div className="row2" style={{ marginTop: 12 }}>
              <Dropdown size="sm" value={kind} onChange={setKind} items={[{ value: "preference", label: "偏好" }, { value: "fact", label: "关于你" }]} />
              <input style={{ flex: 1 }} value={text} onChange={(e) => setText(e.target.value)} placeholder="比如：叫我阿青；回答先给结论；晚上十点后别发提醒" />
              <button className="btn sm" disabled={!text.trim()} onClick={async () => {
                try { await loop.memoryAdd("user", kind, text.trim()); setText(""); load(); } catch (e) { toast(String(e), true); }
              }}>记下</button>
            </div>
          )}
        </div>
      )}
    </Sheet>
  );
}
