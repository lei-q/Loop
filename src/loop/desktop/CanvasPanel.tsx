import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { ChatQueue } from "../ui/ChatQueue";
import { MediaTile } from "../ui/MediaTile";
import { Icon, type IconName } from "../ui/icons";
import { useQuietMinutes } from "../ui/useQuietMinutes";
import { bindDrops, type Payload } from "../ui/fileDrag";
import { dispatch, useSurfaceState } from "./bridge";
import { Surface, type SurfaceControls } from "./Surface";
import { Life } from "./Life";
import { titles } from "./layout";
import {
  forms,
  formNames,
  phaseNames,
  widgets,
  type DesktopState,
  type Item,
  type Request,
  type Widget,
} from "./model";
import "./canvas.css";

type Props = { state: DesktopState; act: (a: Request) => void };
const icons: Record<Widget, IconName> = { chat: "chat", tasks: "clock", todo: "today" };
const statusLabel = { active: "进行中", waiting: "等你处理", paused: "已暂停", queued: "待执行", done: "已完成", failed: "异常", stopped: "已停止" };
function Tool({
  icon,
  label,
  action,
  active,
  disabled,
}: {
  icon: IconName;
  label: string;
  action: () => void;
  active?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      className={"desk-tool" + (active ? " selected" : "")}
      onClick={action}
    >
      <Icon name={icon} size={16} />
    </button>
  );
}

function Mic({ state: s, act }: Props) {
  return (
    <Tool
      icon="mic"
      active={s.listening}
      label={s.listening ? "停止聆听" : "语音输入 · 识别后可编辑"}
      action={() => act({ type: "voice" })}
    />
  );
}

function Composer({ state: s, act }: Props) {
  const [value, set] = useState(s.draft);
  const edits = useRef<string[]>([]);
  useEffect(() => {
    const index = edits.current.lastIndexOf(s.draft);
    if (index >= 0) edits.current.splice(0, index + 1);
    else edits.current = [];
    if (!edits.current.length) set(s.draft);
  }, [s.draft, s.sending]);
  const send = () => {
    if (s.importing || (!value.trim() && !s.files.length)) return;
    edits.current = [];
    set("");
    act({ type: "send", draftId: s.draftId, text: value });
  };
  const compact = s.panel === "capsule";
  return (
    <div className="desk-composer" data-material="">
      {!compact && s.files.length > 0 && (
        <div className="desk-files">
          {s.files.map((path) => (
            <button key={path} title={"移除 " + path} onClick={() => act({ type: "remove", draftId: s.draftId, path })}>
              <MediaTile path={path}/>
              <span>{path.split(/[\\/]/).pop()}</span>
              <Icon name="close" size={12} />
            </button>
          ))}
        </div>
      )}
      <div className="desk-compose-row">
        {!compact && <Tool icon="plus" label="选择附件" action={() => act({ type: "pick" })} />}
        <textarea
          aria-label="给 Loop 发消息"
          rows={compact ? 1 : 2}
          value={value}
          onChange={(e) => {
            const text = e.target.value;
            set(text);
            edits.current.push(text);
            act({ type: "edit", text, draftId: s.draftId });
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              send();
            }
          }}
          placeholder={
            s.listening ? s.voiceInterim || "正在聆听…" : compact ? "写消息…" : "写消息或拖入素材，Enter 发送"
          }
        />
        <Mic state={s} act={act} />
        <Tool
          icon="send"
          label={s.sending ? "排队" : "发送"}
          disabled={s.importing || (!value.trim() && !s.files.length)}
          action={send}
        />
      </div>
    </div>
  );
}

function ChatBody({ state: s, act }: Props) {
  const feed = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const last = s.messages[s.messages.length - 1];
  useLayoutEffect(() => {
    follow.current = true;
  }, [s.draftId]);
  useLayoutEffect(() => {
    if (feed.current && follow.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [last?.text, last?.id, s.draftId]);
  return (
    <>
      <div className="desk-topic">
        <select
          title="切换话题"
          aria-label="切换话题"
          value=""
          onChange={(e) => act({ type: "thread", id: e.target.value })}
        >
          <option disabled value="">
            {s.topic}
          </option>
          {s.topics.map((t) => (
            <option value={t.id} key={t.id}>
              {t.title}
            </option>
          ))}
        </select>
        <Tool icon="plus" label="新话题" action={() => act({ type: "thread", id: "" })} />
        <Tool icon="popOut" label="在工作台打开完整对话" action={() => act({ type: "workChat" })} />
      </div>
      <div
        className="desk-feed"
        ref={feed}
        role="log"
        aria-label="对话内容"
        onScroll={(e) => {
          const n = e.currentTarget;
          follow.current = n.scrollTop + n.clientHeight > n.scrollHeight - 48;
        }}
      >
        {!last && (
          <div className="desk-empty">
            <Life phase={s.phase} />
            <b>想让我做什么？</b>
            <span>可以直接说，也可以拖入图片和文件。</span>
          </div>
        )}
        {s.messages.map((m) => (
          <div className={"desk-line " + (m.role === "loop" ? "assistant" : "user")} key={m.id}>
            {m.role === "loop" && <small>Loop</small>}
            {!!m.files?.length && <small>{m.files.join(" · ")}</small>}
            <div>{m.text}</div>
            {m.detail && (
              <button className="desk-link" onClick={() => act({ type: "workChat" })}>
                查看完整内容 ↗
              </button>
            )}
          </div>
        ))}
      </div>
      <ChatQueue items={s.queued} act={(key, action) => act({ type: "queue", key, action, draftId: s.draftId })}/>
      <Composer key={s.draftId} state={s} act={act} />
    </>
  );
}

function TaskSummary({ item, phone, stale }: { item: Item; phone?: string; stale: boolean }) {
  const active = item.status === "active";
  const quiet = useQuietMinutes(active, JSON.stringify([item.status, item.steps, item.title]));
  const label = active && stale ? "状态待核实" : quiet ? quiet + " 分钟无更新" : statusLabel[item.status];
  return <summary data-motion={active && !stale ? quiet ? "quiet" : "running" : "idle"}>
    <span className="desk-check" aria-hidden>{item.status === "done" ? <Icon name="check" size={13}/>
      : item.status === "stopped" ? "–" : item.status === "failed" || item.status === "waiting" ? "!"
      : active && (quiet || stale) ? <Icon name="clock" size={13}/> : null}</span>
    <span><b>{item.title}</b><small>{phone && phone + " · "}{label}</small></span>
    <Icon name="chevronDown" size={14}/>
  </summary>;
}

function WorkList({ state: s, act, tab }: Props & { tab: "tasks" | "todo" }) {
  const tasks = tab === "tasks";
  const list = tasks ? s.tasks : s.todos;
  const history = list.findIndex(t => ["done", "failed", "stopped"].includes(t.status));
  const pending = history < 0 ? list.length : history;
  const recent = useRef<HTMLDivElement>(null);
  const done = list.filter(t => t.status === "done").length;
  const inspect = (item: Item, action: "inspect" | "discuss") => act({ type: "item", key: item.key, action });
  return (
    <>
      <div className="desk-list-head">
        <span>
          {s.stale
            ? "状态更新失败"
            : s.loadingTasks ? "正在读取任务…"
            : tasks
              ? pending + " 项待完成"
              : list.length + " 项需要你"}
        </span>
        {tasks && history >= 0 && !s.loadingTasks && !s.stale && <button className="desk-link desk-jump"
          onClick={() => recent.current?.scrollIntoView({ block: "start" })}>
          最近 {list.length - pending} 项 · 已完成 {done}<Icon name="arrowDown" size={13}/>
        </button>}
        <Tool icon="refresh" label="刷新" action={() => act({ type: "refresh" })} />
      </div>
      <div className="desk-feed">
        {!list.length && !s.loadingTasks && (
          <div className="desk-empty">
            <Icon name={tasks ? "clock" : "check"} size={29} />
            <b>{s.stale ? "请刷新重试" : tasks ? "暂无进行中的任务" : "暂时没有待办了"}</b>
            {tasks && <span>任务开始后可以在这里查看进度。</span>}
          </div>
        )}
        {list.map((t,index) => {
          const actions = <div className="desk-actions">
            <button onClick={() => inspect(t, "inspect")}>
              {t.approval ? "核对授权" : t.row ? "去处理" : t.run ? "执行过程" : t.thread ? "原对话" : "查看手机"}
            </button>
            {!t.approval && <button onClick={() => inspect(t, "discuss")}>讨论</button>}
            {t.phone && (t.row || t.thread || t.run) && (
              <button onClick={() => act({ type: "phone", id: t.phone! })}>手机</button>
            )}
          </div>;
          const phone = s.phones.find(p => p.id === t.phone)?.name;
          if (tasks) return <div key={t.key}>
            {index === history && <div className="desk-recent" ref={recent}>最近结束 · {list.length - pending} 项</div>}
            <details className={"desk-item desk-task " + t.status} data-material={t.key}>
              <TaskSummary item={t} phone={phone} stale={s.stale}/>
              {t.detail && <p>{t.detail}</p>}
              {actions}
            </details>
          </div>;
          return (
          <article key={t.key} className={"desk-item " + t.status} data-material={t.approval ? undefined : t.key}>
            <div className="desk-upper">
              <i />
              {statusLabel[t.status]}
              {!!t.steps && <span> · 已执行 {t.steps} 步</span>}
              {phone && <span>{phone}</span>}
            </div>
            <b>{t.title}</b>
            {t.detail && <p>{t.detail}</p>}
            {actions}
          </article>
          );
        })}
      </div>
      <div className="desk-list-foot">
        <span>拖入素材可添加到任务对话</span>
        <button className="desk-link" onClick={() => act({ type: tasks ? "history" : "workChat" })}>
          {tasks ? "全部记录" : "完整对话"} ↗
        </button>
      </div>
    </>
  );
}

function More({ state: s, act, controls: c, close }: Props & { controls: SurfaceControls; close: () => void }) {
  const go = (a: Request) => {
    close();
    act(a);
  };
  return (
    <div className="desk-more" data-nodrag="">
      <div className="desk-forms">
        {(["workbench", ...forms] as const).map((m) => (
          <button key={m} aria-pressed={s.panel === m} onClick={() => go({ type: "mode", mode: m })}>
            {formNames[m]}
          </button>
        ))}
      </div>
      <div className="desk-actions">
        {widgets.map((panel) => (
          <button key={panel} onClick={() => go({ type: "widget", panel })}>
            <Icon name={icons[panel]} size={13} />
            {titles[panel]}
          </button>
        ))}
      </div>
      {!!s.phones.length && (
        <div className="desk-actions">
          {s.phones.map((p) => (
            <button key={p.id} onClick={() => go({ type: "phone", id: p.id })}>
              <Icon name="phone" size={14} />
              {p.name}
            </button>
          ))}
        </div>
      )}
      <button onClick={() => go({ type: "files" })}>
        <Icon name="folder" />
        素材与文件
      </button>
      <button
        onClick={() => {
          c.pin();
          close();
        }}
      >
        <Icon name="pin" />
        {c.pinned ? "取消置顶" : "窗口置顶"}
      </button>
      {c.docked && (
        <button
          onClick={() => {
            c.detach();
            close();
          }}
        >
          <Icon name="popOut" />
          解除吸附
        </button>
      )}
      <button onClick={() => go({ type: "sleep" })}>
        <Icon name="moon" />
        {s.sleeping ? "唤醒" : "休眠，暂停提醒"}
      </button>
      <button onClick={() => go({ type: "handsFree" })} disabled={s.listening && !s.handsFree}>
        <Icon name="mic" />
        {s.handsFree ? "关闭免手动聆听" : "开启免手动聆听"}
      </button>
      <small>
        开启后持续使用麦克风。说「Loop，帮我看今天的任务，发送」。单次输入只写入草稿。
        {isTauri() && /Win/.test(navigator.platform) ? "语音在本机识别。" : "系统识别服务可能需要联网。"}
      </small>
    </div>
  );
}

function Orb({ state: s, act, controls: c }: Props & { controls: SurfaceControls }) {
  const timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const expand = () => act({ type: "mode", mode: "sidebar", tab: "chat" });
  return (
    <div
      className="desk-orb"
      data-grip=""
      role="button"
      tabIndex={0}
      title={s.status + " · 单击展开胶囊 · 双击对话 · 右键休眠或唤醒"}
      aria-label={s.status}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && e.key === "Enter") expand();
      }}
      onClick={() => {
        clearTimeout(timer.current);
        timer.current = window.setTimeout(
          () => act(s.sleeping ? { type: "sleep" } : { type: "mode", mode: "capsule" }),
          260,
        );
      }}
      onDoubleClick={() => {
        clearTimeout(timer.current);
        expand();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        act({ type: "sleep" });
      }}
    >
      <Life phase={s.phase} level={s.voiceLevel} />
      <div className="orb-pin" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        <Tool icon="pin" label={c.pinned ? "取消置顶" : "置顶"} active={c.pinned} action={c.pin} />
      </div>
      <div className="orb-mic" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        <Mic state={s} act={act} />
      </div>
      {s.todos.length > 0 && !s.sleeping && <span className="orb-count">{s.todos.length}</span>}
    </div>
  );
}

export function CanvasPanel({ state: s, act }: Props) {
  const [more, setMore] = useState(false);
  const latest = useRef({ s, act });
  latest.current = { s, act };
  useEffect(() => setMore(false), [s.panel]);
  const orb = s.panel === "orb",
    capsule = s.panel === "capsule",
    side = s.panel === "sidebar";
  const tab = widgets.includes(s.panel as Widget) ? (s.panel as Widget) : s.tab;
  const [dropping, setDropping] = useState(false);
  useEffect(() => {
    let hot: HTMLElement | null = null;
    const receive = (payload: Payload | null, x: number, y: number, end: boolean) => {
      const { s, act } = latest.current;
      hot?.classList.remove("desk-target");
      hot = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-material]") ?? null;
      if (payload && !end) hot?.classList.add("desk-target");
      setDropping(!!payload && !end);
      if (!end || !payload) return;
      const item = hot?.dataset.material;
      if ((s.panel === "tasks" || s.panel === "todo" || (s.panel === "sidebar" && s.tab !== "chat")) && !item)
        return act({ type: "error", text: "请将素材拖到具体的任务上" });
      act({ type: "drop", draftId: s.draftId, payload, item: item || undefined });
    };
    if (isTauri()) return bindDrops(receive);
    const preview = (event: Event) => {
      const { payload, x, y, end } = (event as CustomEvent).detail;
      receive(payload, x, y, end);
    };
    const event = "loop-preview-drop-" + s.panel;
    window.addEventListener(event, preview);
    return () => window.removeEventListener(event, preview);
  }, [s.panel]);
  useEffect(() => {
    if (!isTauri()) return;
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      if (e.key === "Escape") {
        if (more) setMore(false);
        else if (s.listening) act({ type: "voice" });
        else if (side || capsule) act({ type: "mode", mode: "orb" });
        else act({ type: "close" });
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === "Space") {
        e.preventDefault();
        act({ type: "widget", panel: "chat" });
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [more, side, capsule, orb, s.listening, act]);
  const bar = (c: SurfaceControls): ReactNode => (
    <>
      <div className="desk-hd" data-grip="" title="拖动移动窗口，靠近屏幕边缘松手可隐藏">
        <button className="desk-mark" title="切换到生命体" onClick={() => act({ type: "mode", mode: "orb" })}>
          <Life phase={s.phase} level={s.voiceLevel} />
        </button>
        <div className="desk-name">
          <b>{capsule ? (s.listening ? "麦克风开启" : s.status) : side ? "Loop" : titles[s.panel]}</b>
          {!capsule && <small>{s.listening ? "麦克风开启 · 点话筒关闭" : s.status}</small>}
        </div>
        <Tool icon="pin" active={c.pinned} label={c.pinned ? "取消置顶" : "置顶"} action={c.pin} />
        {capsule ? (
          <>
            <Tool
              icon="panelRight"
              label="展开侧边栏"
              action={() => act({ type: "mode", mode: "sidebar", tab: "chat" })}
            />
            <Tool icon="home" label="工作台" action={() => act({ type: "mode", mode: "workbench" })} />
          </>
        ) : (
          <>
            <Tool icon="settings" label="形态与窗口" active={more} action={() => setMore(!more)} />
            <Tool icon="close" label={side ? "回到工作台" : "关闭"} action={() => act({ type: "close" })} />
          </>
        )}
      </div>
      {side && (
        <div className="desk-tabs">
          {widgets.map((w) => (
            <button key={w} aria-pressed={s.tab === w} onClick={() => act({ type: "tab", tab: w })}>
              {w === "chat" ? "对话" : w === "tasks" ? "任务" : "待办"}
              {w === "todo" && s.todos.length > 0 && <span>{s.todos.length}</span>}
            </button>
          ))}
          <Tool icon="popOut" label="独立打开此面板" action={() => act({ type: "widget", panel: s.tab })} />
        </div>
      )}
    </>
  );
  const last = s.messages[s.messages.length - 1];
  return (
    <Surface
      key={s.panel}
      panel={s.panel}
      tone={s.stale || s.todos.some((t) => t.status === "failed") ? "error" : s.todos.length ? "need" : "ok"}
      busy={dropping || s.listening || more}
      status={s.status}
      reveal={s.reveal}
      onError={(e) => act({ type: "error", text: String(e) })}
    >
      {(c) => (
        <div
          className={"desk-panel" + (dropping ? " desk-target" : "")}
          data-phase={s.phase}
          onPointerDown={(e) => {
            if (more && !(e.target as Element).closest(".desk-more,.desk-hd")) setMore(false);
          }}
        >
          {orb ? (
            <Orb state={s} act={act} controls={c} />
          ) : (
            <>
              {bar(c)}
              {more && <More state={s} act={act} controls={c} close={() => setMore(false)} />}
              {s.listening && !capsule && (
                <button className="desk-listening" onClick={() => act({ type: "voice" })}>
                  <i />
                  {s.voiceInterim || (s.handsFree ? "免手动聆听中" : "正在聆听")} · 停止
                </button>
              )}
              {!capsule && s.todos.length > 0 && tab !== "todo" && (
                <button
                  className="desk-prompt"
                  onClick={() => (side ? act({ type: "tab", tab: "todo" }) : act({ type: "widget", panel: "todo" }))}
                >
                  {s.todos.length} 项需要你 · {s.todos[0].title}
                </button>
              )}
              {capsule ? (
                <>
                  <button
                    className="desk-summary"
                    title="展开对话或待办"
                    onClick={() =>
                      act({ type: "mode", mode: "sidebar", tab: !s.queued.length && s.phase === "attention" ? "todo" : "chat" })
                    }
                  >
                    {s.queued.length ? s.queued.length + " 条待发送 · 展开可插入" : s.files.length
                      ? s.files.length + " 个附件 · 展开查看"
                      : s.phase === "attention"
                        ? "查看待办 →"
                        : last?.role === "loop"
                          ? last.text
                          : s.topic}
                  </button>
                  <Composer key={s.draftId} state={s} act={act} />
                </>
              ) : tab === "chat" ? (
                <ChatBody state={s} act={act} />
              ) : (
                <WorkList state={s} act={act} tab={tab} />
              )}
            </>
          )}
          {s.notice && !orb && (
            <div className="desk-notice" role="status">
              {s.notice}
            </div>
          )}
          <span className="desk-aria" role="status" aria-live="polite">
            {phaseNames[s.phase]} · {s.status}
          </span>
        </div>
      )}
    </Surface>
  );
}

export function CanvasWindow() {
  const state = useSurfaceState<DesktopState>();
  if (!state) return null;
  return (
    <div className={"loop " + state.theme}>
      <CanvasPanel state={state} act={dispatch} />
    </div>
  );
}
