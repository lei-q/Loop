import { promptEvidence, systemMessages } from "./prompt-evidence";
import type { LensCall } from "../../../shared/lens";
import { useState, useEffect, useMemo } from "react";
import {LiveEditor, type Links} from "./live-editor";
import type { Store, Asset } from "./domain";
type Props = Links & {
  manage?: (key: string) => void;
  s: Store;
  demo: boolean;
  save: (action: unknown, message: string) => Promise<boolean>;
};
export function useAssets(demo: boolean) {
  const [list, set] = useState<Asset[]>([]);
  const [error, fail] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    fail("");
    fetch("/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ space: demo ? "demo" : "local", assets: true }),
    })
      .then((r) => {
        if (!r.ok) throw Error();
        return r.json();
      })
      .then((x) => {
        if (active) set(x);
      })
      .catch(() => {
        if (active) fail("读取内置版本失败");
      });
    return () => {
      active = false;
    };
  }, [demo, attempt]);
  useEffect(()=>{
    const update=()=>retry(n=>n+1);
    window.addEventListener("loop-prompt",update);
    return ()=>window.removeEventListener("loop-prompt",update);
  },[]);
  return {
    list,
    notice: error ? (
      <p role="alert">
        {error} <button onClick={() => retry((n) => n + 1)}>重试</button>
      </p>
    ) : !list.length ? (
      <p role="status">正在读取模板…</p>
    ) : null,
  };
}

export function RequestPrompts({ call, method, ...props }: Props & { call: LensCall; method: string }) {
  const { list, notice } = useAssets(props.demo);
  const rows = useMemo(
    () =>
      promptEvidence(
        call.parts,
        list.filter((a) => a.prompt),
        method,
      ),
    [list, call, method],
  );
  const messages = systemMessages(call);
  const [q, search] = useState("");
  const [showContext, more] = useState(false);
  const [showTools, toggle] = useState(false);
  const [selected, select] = useState("");
  const tools = rows.filter((r) => r.part.kind === "工具定义").length;
  const contexts = rows.filter((r) => r.context).length;
  const visible = rows.filter(
    (r) =>
      (showTools || r.part.kind !== "工具定义") &&
      (showContext || !r.context) &&
      [r.text, r.part.id, r.part.source, r.part.reason, ...r.matches.map((a) => a.prompt?.title)]
        .join(" ")
        .toLowerCase()
        .includes(q.trim().toLowerCase()),
  );
  const asset = list.find((a) => a.id === selected);
  return (
    <>
      {asset && (
        <div className="pr-review">
          <button onClick={() => select("")}>← 返回本轮提示词</button>
          <Editor
            {...props}
            asset={asset}

            key={asset.id + asset.rev}
          />
        </div>
      )}
      <div className="pr-run" hidden={!!asset}>
        <div className="row">
          <b>本轮输入 · {rows.length - tools - contexts} 个片段</b>
          <button aria-pressed={showTools} onClick={() => toggle(!showTools)}>
            工具说明 · {tools}
          </button>
          <button aria-pressed={showContext} onClick={() => more(!showContext)}>
            上下文与工具结果 · {contexts}
          </button>
        </div>
        {messages.length ? (
          <details>
            <summary>查看系统提示词全文 · 已脱敏</summary>
            {messages.map((m, i) => (
              <div key={i}>
                <small>
                  {m.role} · {m.text.length} 字符
                </small>
                <pre>{m.text}</pre>
              </div>
            ))}
          </details>
        ) : (
          <p>{call.body ? "请求中未找到独立的系统文本。" : "本次没有保留请求正文。开启深度采集后发起新任务再查看。"}</p>
        )}
        <small>按请求顺序核对。补载来自工具结果。正文差异也可能来自脱敏、动态拼接或版本变化。</small>
        {notice}
        {!notice && !rows.some(r=>r.matches.length>0)&&(
          <p className="warn">本轮无法确认使用了哪个内置模板。请先核对请求原文，也可到「提示词与能力」按角色或原文搜索。</p>
        )}
        <input
          type="search"
          aria-label="筛选本轮提示词"
          placeholder="搜索本轮原文、模块、来源或触发原因"
          value={q}
          onChange={(e) => search(e.target.value)}
        />
        {!visible.length && <p>{rows.length ? "当前条件下没有片段。" : "本轮未记录提示词片段。"}</p>}
        {visible.map(({ part, text, matches, status, index }) => (
          <details key={index} className="pr-part">
            <summary>
              <b>
                {index + 1}　{matches.length === 1 ? matches[0].prompt?.title : part.id}
              </b>
              　{part.kind} · {part.chars} 字符 · {status}
            </summary>
            <small>{[part.id, part.reason, part.source].filter(Boolean).join(" · ")}</small>
            {text ? <pre>{text}</pre> : <p>没有可核对的正文。</p>}
            {matches.map((a) => (
              <div key={a.id}>
                <small>
                  {a.prompt?.source} · {a.prompt?.when}
                </small>
                <button className="link" onClick={() => select(a.id)}>
                  编辑提示词 · {a.prompt?.title} →
                </button>
              </div>
            ))}
          </details>
        ))}
      </div>
    </>
  );
}

export function Assets({ s, demo, save, manage, promptsOnly,initial, ...links }: Props & { initial?:string;promptsOnly?: boolean }) {
  const { list, notice } = useAssets(demo);
  const [q, search] = useState("");
  const [stage, scope] = useState("");
  const [kind, filter] = useState("系统提示词");
  const [id, select] = useState(initial||"");
  const prompts = kind === "系统提示词";
  const all = list.filter((a) => a.kind === kind && a.id!=="prompt/ERRAND_SYSTEM");
  const stages = [...new Set(all.map((a) => a.prompt?.stage).filter(Boolean))];
  const rows = all.filter(
    (a) =>
      (!stage || a.prompt?.stage === stage) &&
      [a.id, a.prompt?.title, a.prompt?.when, a.prompt?.source, a.body, a.original]
        .join(" ")
        .toLowerCase()
        .includes(q.toLowerCase().trim()),
  );
  const asset = rows.find((x) => x.id === id) ?? rows[0];
  return (
    <>
      {!promptsOnly && (
        <div className="filters">
          {["系统提示词", "Skill", "平台知识"].map((t) => (
            <button
              key={t}
              aria-pressed={kind === t}
              onClick={() => {
                filter(t);
                scope("");
                search("");
              }}
            >
              {t}
            </button>
          ))}
          <small>提示词可直接保存，技能在技能管理中维护。</small>
        </div>
      )}
      {kind !== "系统提示词" && asset && (
        <div className="filters">
          <button onClick={() => manage?.(asset.id.split("/").slice(0, 2).join("/").replace(/\.md$/, ""))}>
            在技能管理中打开 →
          </button>
          <small>新技能、来源更新与发布统一在技能管理处理。这里保留旧版记录。</small>
        </div>
      )}
      {prompts && (
        <div className="filters pr-filters">
          <button aria-pressed={!stage} onClick={() => scope("")}>
            全部 · {all.length}
          </button>
          {stages.map((k) => (
            <button key={k} aria-pressed={stage === k} onClick={() => scope(k || "")}>
              {k} · {all.filter((a) => a.prompt?.stage === k).length}
            </button>
          ))}
        </div>
      )}
      <div className="layout versions pr-library">
        <aside>
          <div className="search">
            <input
              type="search"
              aria-label="查找组件"
              placeholder="搜索名称、原文、标识或源码路径"
              value={q}
              onChange={(e) => search(e.target.value)}
            />
            <code>{rows.length} 项</code>
          </div>
          <div className="scroll" key={stage + q}>
            {rows.map((a) => (
              <button className="item" key={a.id} aria-pressed={a === asset} onClick={() => select(a.id)}>
                <b>{a.prompt?.title || a.id}</b>
                <small>
                  {a.prompt && a.prompt.stage + " · " + a.id.slice(7)} {a.stale?" · 需核对":a.original && a.body!==a.original?" · 已修改":""}
                </small>
              </button>
            ))}
          </div>
        </aside>
        {asset ? (
          <Editor key={asset.id + ":" + asset.rev} {...{ s, save, demo, asset, ...links }} />
        ) : (
          <section>
            {notice || (
              <>
                没有匹配的组件。
                <button
                  onClick={() => {
                    search("");
                    scope("");
                  }}
                >
                  清除筛选
                </button>
              </>
            )}
          </section>
        )}
      </div>
    </>
  );
}
function Editor({asset, demo, ...props}:Props & {asset:Asset}) {
  if(demo || !asset.prompt) return <section>
    <h2>{asset.prompt?.title || asset.id}</h2>
    {demo && <button className="primary" onClick={()=>props.local?.(asset.id)}>切换到本机编辑</button>}
    <pre>{asset.body}</pre>
  </section>;
  return <LiveEditor {...props} asset={asset}/>;
}
