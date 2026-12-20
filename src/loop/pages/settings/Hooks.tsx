import { useEffect, useState } from "react";
import { HOOK_EVENT, HookDef, HookEvent, HooksList, loop } from "../../api";
import { Dropdown } from "../../ui/Dropdown";
import { SectionHead, Tag, Toggle } from "../../ui/kit";
import { Sheet } from "../../ui/Sheet";
import { ImportSheet } from "./ImportSheet";
import type { Ctx } from "../../LoopApp";
import { Icon } from "../../ui/icons";

const TOOL_EVENTS = ["PreToolUse", "PostToolUse"];
const TEMPLATES: { name: string; hook: Pick<HookDef, "event" | "matcher" | "command"> }[] = [
  { name: "拦下写入、删除类的调用", hook: { event: "PreToolUse", matcher: "mcp__.*__(write|edit|delete|move).*", command: "echo '这类操作被我的 hook 拦下了' >&2; exit 2" } },
  { name: "每次回答存一份记录", hook: { event: "Stop", matcher: "", command: "cat >> ~/loop-answers.jsonl; echo >> ~/loop-answers.jsonl" } },
  { name: "告诉模型现在几点", hook: { event: "UserPromptSubmit", matcher: "", command: "date '+现在是 %Y-%m-%d %H:%M，星期%u'" } },
];

/**
 * Hook: a shell command run at a point in the 对话, written the way Claude Code's hooks are (the
 * event arrives as JSON on stdin; exit 2 stops the thing; anything else only warns). A hook runs
 * with all the rights the user has on this computer, so each one is shown in full and has to be allowed.
 */
export function Hooks({ ctx }: { ctx: Ctx }) {
  const [data, setData] = useState<HooksList | null>(null);
  const [edit, setEdit] = useState<null | HookDef>(null);
  const [importing, setImporting] = useState(false);
  const load = () => loop.hooksList().then(setData).catch((e) => { setData({ hooks: [], pluginHooks: [], events: [], harness: "pi" }); ctx.toast(String(e), true); });
  useEffect(() => { load(); }, []);
  const act = async (f: () => Promise<unknown>, ok?: string) => { try { await f(); if (ok) ctx.toast(ok); } catch (e) { ctx.toast(String(e), true); } load(); };
  const blank: HookDef = { id: "", event: "PreToolUse", matcher: "", command: "", timeout: 60, enabled: true, origin: "", approvedAt: null };

  const row = (h: HookDef, mine: boolean) => {
    const ev = HOOK_EVENT[h.event as HookEvent];
    return (
      <div key={h.id} className={`hk ${h.enabled ? "" : "off"}`} onClick={() => mine && setEdit(h)} role={mine ? "button" : undefined} tabIndex={mine ? 0 : undefined}
        onKeyDown={(e) => mine && (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setEdit(h))}>
        <Tag tone="orange">{ev?.label ?? h.event}</Tag>
        {TOOL_EVENTS.includes(h.event) && <span className="hk-m mono" title="匹配的工具">{h.matcher || "所有工具"}</span>}
        <span className="hk-c mono" title={h.command}>{h.command}</span>
        {!h.approvedAt && <Tag tone="amber">还没允许运行</Tag>}
        {h.origin && <Tag>插件 · {h.origin}</Tag>}
        {mine
          ? <Toggle on={h.enabled} onChange={(v) => act(() => loop.hookSetEnabled(h.id, v))} label={h.enabled ? "关掉这条 hook" : "打开这条 hook"} />
          : <span className="dim hk-n">跟着插件</span>}
      </div>
    );
  };

  return (
    <>
      <SectionHead title="Hook" sub="在对话的某个时刻自动运行一条命令：拦下某类操作、存一份记录、给模型补充信息。写法和 Claude Code 的 hook 一样，那边的脚本可以直接用。">
        <button className="btn gh" onClick={() => setImporting(true)}>从 Claude Code 导入</button>
        <button className="btn pri" onClick={() => setEdit(blank)}><Icon name="plus" size={15}/> 添加</button>
      </SectionHead>
      {data?.harness === "ai-sdk" && (
        <div className="inst-warn row2"><span><Icon name="warning" size={14}/> 对话现在用的是旧版引擎，hook 只在 pi 引擎下生效。</span><span style={{ flex: 1 }} /><button className="btn sm" onClick={() => act(() => loop.setHarness("pi"), "对话改用 pi 引擎")}>切到 pi</button></div>
      )}
      <div className="inst-warn"><Icon name="warning" size={14}/> Hook 用你的身份运行，能读写你电脑上的一切。只加你看得懂、信得过的命令。</div>
      {data && (
        <div className="card set-card">
          <h4 className="h4">我的 hook <span className="dim">{data.hooks.length}</span></h4>
          {data.hooks.length === 0 && <div className="dim set-empty">还没有。点右上角「添加」，或者从模板开始。</div>}
          <div className="hk-list">{data.hooks.map((h) => row(h, true))}</div>
        </div>
      )}
      {data && data.pluginHooks.length > 0 && (
        <div className="card set-card">
          <h4 className="h4">插件带来的 hook <span className="dim">{data.pluginHooks.length}</span></h4>
          <div className="hk-list">{data.pluginHooks.map((h) => row(h, false))}</div>
        </div>
      )}
      <div className="src">命令从标准输入收到这次事件的 JSON（hook_event_name、tool_name、tool_input…）。退出码 2 = 拦下，其他非 0 只提醒；hook 说「允许」不算数，该问你的还是会问你。每次运行都记在 MCP 的调用记录里。</div>
      {edit && <HookSheet ctx={ctx} hook={edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); load(); }} />}
      {importing && <ImportSheet ctx={ctx} kinds={["hook"]} onClose={() => setImporting(false)} onDone={() => { setImporting(false); load(); }} />}
    </>
  );
}

function HookSheet({ ctx, hook, onClose, onDone }: { ctx: Ctx; hook: HookDef; onClose: () => void; onDone: () => void }) {
  const isNew = !hook.id;
  const [event, setEvent] = useState(hook.event);
  const [matcher, setMatcher] = useState(hook.matcher);
  const [command, setCommand] = useState(hook.command);
  const [timeout, setTimeoutSec] = useState(String(hook.timeout));
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const changed = isNew || command.trim() !== hook.command || !hook.approvedAt;
  const ready = !!command.trim() && (!changed || ack);
  const save = async () => {
    setBusy(true); setErr("");
    try {
      await loop.hookSave({ ...hook, event, matcher: TOOL_EVENTS.includes(event) ? matcher : "", command, timeout: Number(timeout) || 60 }, changed && ack);
      ctx.toast(isNew ? "hook 添加好了" : "保存好了");
      onDone();
    } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  const del = async () => { try { await loop.hookRemove(hook.id); ctx.toast("删除了"); onDone(); } catch (e) { setErr(String(e)); } };
  return (
    <Sheet icon="⚑" title={isNew ? "添加 Hook" : "编辑 Hook"} sub="在对话的某个时刻自动运行一条命令" width={660} onClose={onClose}
      foot={<>
        {!isNew && <button className="btn danger" disabled={busy} onClick={del}>删除</button>}
        <span className="sp" />
        <button className="btn gh" onClick={onClose}>取消</button>
        <button className="btn pri" disabled={busy || !ready} onClick={save}>{busy ? "保存中…" : changed ? "保存并允许运行" : "保存"}</button>
      </>}>
      <div className="inst">
        {isNew && (
          <div>
            <div className="dim inst-h">从模板开始：</div>
            <div className="hk-tpl">{TEMPLATES.map((t) => <button key={t.name} className="chip" onClick={() => { setEvent(t.hook.event); setMatcher(t.hook.matcher); setCommand(t.hook.command); setAck(false); }}>{t.name}</button>)}</div>
          </div>
        )}
        <div className="form mcp-form">
          <label>什么时候运行
            <Dropdown value={event} onChange={setEvent} items={(Object.keys(HOOK_EVENT) as HookEvent[]).map((k) => ({ value: k, label: HOOK_EVENT[k].label, note: HOOK_EVENT[k].note }))} />
          </label>
          {TOOL_EVENTS.includes(event) && <label>匹配哪些工具（正则，留空 = 所有；MCP 工具叫 mcp__服务名__工具名）<input value={matcher} onChange={(e) => setMatcher(e.target.value)} placeholder="mcp__filesystem__.*" /></label>}
          <label>命令<textarea className="mcp-ta" value={command} onChange={(e) => { setCommand(e.target.value); setAck(false); }} placeholder={"./check.sh\n（会收到这次事件的 JSON；退出码 2 = 拦下）"} /></label>
          <label>超时（秒）<input value={timeout} onChange={(e) => setTimeoutSec(e.target.value.replace(/\D/g, ""))} inputMode="numeric" style={{ width: 120 }} /></label>
        </div>
        {changed && command.trim() && (
          <label className="inst-ow mcp-ack">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            <span>我看过了：这会在我的电脑上运行<b className="mono"> {command.trim().split("\n")[0]} </b>，它能读写我的文件、联网</span>
          </label>
        )}
        {err && <div className="down inst-err">{err}</div>}
        <div className="src">命令在 ~/.loop 目录下用 sh 运行，只带最基本的环境变量（没有你的密钥）。超过时间会被连同它启动的程序一起停掉。</div>
      </div>
    </Sheet>
  );
}
