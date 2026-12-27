import { useEffect, useState } from "react";
import { diffLines } from "diff";
import { checkChange } from "./asset-review";
import type { Asset, Store } from "./domain";
import type { PromptStore } from "./prompt-store";

type Edit = ReturnType<PromptStore["history"]>[number];
type Result = ReturnType<PromptStore["verify"]>;
export type Context = { run: string; call: number };
export type Links = {
  source?: Context;
  verify?: (id: string) => void;
  inspect?: (run: string, call: number) => void;
  local?: (id?: string) => void;
};
const drafts = new Map<string, string>();
window.addEventListener("beforeunload", (e) => {
  if (!drafts.size) return;
  e.preventDefault();
  e.returnValue = "";
});
const time = (at: number) => new Date(at).toLocaleString("zh-CN", { hour12: false });
async function api<T>(prompt: object): Promise<T> {
  const r = await fetch("/api", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ space: "local", prompt }),
  });
  const data = await r.json();
  if (!r.ok) throw Error(data.error || "操作失败，请重试");
  return data;
}
function useHistory(id?: string) {
  const [rows, set] = useState<Edit[]>([]),
    [error, fail] = useState("");
  useEffect(() => {
    let current = true;
    api<Edit[]>({ op: "history", id })
      .then((items) => {
        if (current) set(items);
      })
      .catch((e) => {
        if (current) fail(e.message);
      });
    return () => {
      current = false;
    };
  }, [id]);
  return { rows, error };
}
function Delta({ before, body }: { before: string; body: string }) {
  const changes = diffLines(before, body, { maxEditLength: 1600 });
  return (
    <pre className="lp-diff">
      {changes
        ? changes.map((p, i) => (
            <span key={i} className={p.added ? "mint" : p.removed ? "red" : ""}>
              {p.added ? "+ " : p.removed ? "− " : "  "}
              {p.value}
              {!p.value.endsWith("\n") && "\n"}
            </span>
          ))
        : "改动较大，请分别查看原文和现文。"}
    </pre>
  );
}
export function LiveEditor({ asset: a, s, source, verify }: { asset: Asset; s: Store } & Links) {
  const key = a.id + "@" + a.rev;
  const [body, set] = useState(drafts.get(key) ?? a.body);
  const [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const { rows, error: loadError } = useHistory(a.id);
  const previous = s.assets?.filter((r) => r.id === a.id).reverse() ?? [];
  const changed = body !== a.body;
  const issues = changed ? checkChange(a.body, body) : [];
  const archived = a.id === "prompt/ERRAND_SYSTEM";
  const edit = (text: string) => {
    set(text);
    fail("");
    if (text === a.body) drafts.delete(key);
    else drafts.set(key, text);
  };
  async function apply(text: string) {
    if (busy || text === a.body) return;
    wait(true);
    fail("");
    try {
      const result = await api<{ rev: string }>({
        op: "save",
        change: { id: a.id, base: a.base, parent: a.rev, body: text, ...source },
      });
      drafts.delete(key);
      window.dispatchEvent(new CustomEvent("loop-prompt", { detail: { id: a.id, body: text, rev: result.rev } }));
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const undo = (text: string) => {
    if (confirm("恢复这版内容？本机下一次匹配的请求将使用它。")) void apply(text);
  };
  return (
    <section className="lp-editor">
      <div className="row">
        <span className="tag">{a.prompt?.stage}</span>
        <code>{a.id.slice(7)}</code>
      </div>
      <h2>{a.prompt?.title}</h2>
      <p>{a.prompt?.when}</p>
      {archived ? (
        <p>旧版 JSON 动作已停用。请编辑「手机动作 · Pi」。</p>
      ) : (
        <>
          <div className="row lp-controls">
            <small className={changed ? "warn" : "mint"}>
              {changed ? "有未保存的修改" : a.body === a.original ? "当前使用默认版本" : "本机已生效"} · {body.length}{" "}
              字符
            </small>
            {changed && (
              <button disabled={busy} onClick={() => edit(a.body)}>
                撤销编辑
              </button>
            )}
            {!changed && rows.length > 0 && <button onClick={() => verify?.(a.id)}>查看复测</button>}
            <button className="primary" disabled={busy || !changed || !!issues.length} onClick={() => apply(body)}>
              {busy ? "正在保存…" : "保存并生效"}
            </button>
          </div>
          <small>保存后本机下一次匹配的请求生效。随项目提交后进入下一版。</small>
        </>
      )}
      {a.stale && <p className="warn">源码已变化，旧修改已暂停。请对照历史重新保存。</p>}
      {(error || issues.length > 0) && (
        <p role="alert" className="red">
          {error || issues.join("，")}
        </p>
      )}
      <textarea
        aria-label="提示词正文"
        rows={12}
        readOnly={archived || busy}
        value={body}
        onChange={(e) => edit(e.target.value)}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === "s") {
            e.preventDefault();
            if (changed && !issues.length && !archived) void apply(body);
          }
        }}
      />
      {changed && (
        <details>
          <summary>查看未保存的改动</summary>
          <Delta before={a.body} body={body} />
        </details>
      )}
      <details>
        <summary>默认版本与来源 · {a.prompt?.source}</summary>
        <pre>{a.original}</pre>
        {a.original !== a.body && !archived && (
          <button disabled={busy} onClick={() => undo(a.original!)}>
            恢复默认并生效
          </button>
        )}
      </details>
      {loadError && <p role="alert">{loadError}</p>}
      {!!rows.length && (
        <details>
          <summary>修改记录 · {rows.length}</summary>
          {rows.map((v) => (
            <details key={v.no}>
              <summary>
                {time(v.at)} {v.body === a.body ? " · 与当前一致" : ""}
              </summary>
              <Delta before={v.before} body={v.body} />
              <button disabled={busy || v.before === a.body || v.base !== a.base} onClick={() => undo(v.before)}>
                恢复到这次修改前
              </button>
              {v.body !== a.body && <button onClick={() => edit(v.body)}>载入这版</button>}
            </details>
          ))}
        </details>
      )}
      {!!previous.length && (
        <details>
          <summary>旧版候选 · 未自动应用</summary>
          {previous.map((v) => (
            <div key={v.no}>
              <p>
                #{v.no} {v.reason}
              </p>
              <button onClick={() => edit(v.body)}>载入编辑器</button>
            </div>
          ))}
        </details>
      )}
    </section>
  );
}

function Comparison({ row, inspect }: { row: Edit } & Links) {
  const [result, set] = useState<Result>(),
    [error, fail] = useState(""),
    [n, refresh] = useState(0);
  useEffect(() => {
    let current = true;
    fail("");
    set(undefined);
    api<Result>({ op: "verify", no: row.no })
      .then((v) => {
        if (current) set(v);
      })
      .catch((e) => {
        if (current) fail(e.message);
      });
    return () => {
      current = false;
    };
  }, [row.no, n]);
  return (
    <>
      <div className="row lp-controls">
        <b>实际请求对比</b>
        <button onClick={() => refresh(n + 1)}>刷新复测</button>
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : !result ? (
        <p>正在核对请求…</p>
      ) : (
        <>
          <p>
            {!result.active
              ? "当前已使用其他版本。"
              : !result.after
                ? "尚未在后续请求中核实这版内容。请开启深度采集，在 LOOP 重问同一句话后刷新。"
                : result.same
                  ? "已找到同问题、同模型、同角色的前后请求。请核对结果。"
                  : "已找到新版请求，缺少同条件对照，暂不能判断是否改善。"}
          </p>
          <small>
            只比对采集到的模板内容或指纹。脱敏、动态变量、采集关闭或过期可能导致无法核实。不会自动重跑手机操作。
          </small>
          <div className="lp-pair">
            {[result.before, result.after].map((c, i) => (
              <div key={i}>
                <b>{i ? "修改后" : "修改前"}</b>
                {c ? (
                  <>
                    <p>{c.question || "仅统计"} </p>
                    <small>
                      {time(c.at)} · {c.model} · 第 {c.call} 次
                    </small>
                    <p>
                      {c.status ?? "未记录状态"} · {c.stop || "未记录结束原因"} · {c.ms ?? "—"} ms
                    </p>
                    <p>
                      输入 {c.input ?? "—"} / 输出 {c.output ?? "—"} Token
                    </p>
                    <p className="warn">{c.issues.join("、") || "未命中诊断规则"}</p>
                    {c.answer && (
                      <details>
                        <summary>回复摘录</summary>
                        <p>{c.answer}</p>
                      </details>
                    )}
                    <button onClick={() => inspect?.(c.run, c.call)}>查看请求</button>
                  </>
                ) : (
                  <p>暂无匹配记录</p>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );
}

export function Changes({
  assets,
  initial,
  inspect,
  edit,
  no,
  choose,
}: { no?: number; choose: (n: number) => void; assets: Asset[]; initial: string; edit: (id: string) => void } & Links) {
  const { rows, error } = useHistory();
  const row = rows.find((x) => x.no === no) ?? rows.find((x) => x.id === initial) ?? rows[0];
  const find = (id: string) => assets.find((a) => a.id === id);
  if (error) return <p role="alert">{error}</p>;
  if (!row)
    return (
      <section>
        <h2>还没有在本机保存提示词</h2>
        <p>保存后，这里会显示改动前后内容和实际请求对比。技能的发布与恢复记录在各自的技能详情中。</p>
        <button onClick={() => edit("")}>编辑提示词</button>
      </section>
    );
  return (
    <div className="layout versions">
      <aside>
        <div className="sidehead">最近 {rows.length} 次保存</div>
        <div className="scroll">
          {rows.map((v) => (
            <button className="item" aria-pressed={row.no === v.no} key={v.no} onClick={() => choose(v.no)}>
              <b>{find(v.id)?.prompt?.title || v.id}</b>
              <small>
                {time(v.at)} · {v.body === find(v.id)?.body ? "与当前一致" : "历史版本"}
              </small>
            </button>
          ))}
        </div>
      </aside>
      <section>
        <div className="row lp-controls">
          <h2>{find(row.id)?.prompt?.title || row.id}</h2>
          <button onClick={() => edit(row.id)}>编辑或恢复</button>
        </div>
        <Delta before={row.before} body={row.body} />
        <Comparison key={row.no} row={row} inspect={inspect} />
      </section>
    </div>
  );
}
