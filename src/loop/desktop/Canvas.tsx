import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Ctx } from "../LoopApp";
import type { Approval } from "../api";
import { queueAction, select, setDraft } from "../pages/chatStore";
import { deliver } from "../ui/Files";
import { changeDraft } from "../ui/fileDraft";
import { Icon } from "../ui/icons";
import { Logo, type LogoMood } from "../ui/Logo";
import { useActivity } from "./activity";
import { useDeskChat } from "./chat";
import { resetEvent, WindowHost } from "./bridge";
import { keyOf, titles, type Panel } from "./layout";
import {
  forms,
  formNames,
  phaseFor,
  phaseNames,
  widgets,
  type DesktopState,
  type Form,
  type Mode,
  type Request,
  type Slot,
  type Widget,
} from "./model";
import { useDictation } from "./voice";
import { CanvasPanel } from "./CanvasPanel";
import "./canvas.css";

async function restoreMain() {
  if (!isTauri()) return;
  const main = getCurrentWindow();
  await main.show();
  await main.unminimize();
  await main.setFocus();
}

type Props = {
  ctx: Ctx;
  mood?: LogoMood;
  approval?: Approval;
  stale: boolean;
  onActive: (active: boolean) => void;
  phone: string | null;
  openPhone: (id: string) => void;
  closePhone: () => void;
};

export function Canvas({ ctx, mood, approval, stale, onActive, phone, openPhone, closePhone }: Props) {
  const [mode, setMode] = useState<Mode>("workbench");
  const [tab, setTab] = useState<Widget>("chat");
  const [panels, setPanels] = useState<Widget[]>([]);
  const [reveal, setReveal] = useState<Partial<Record<Slot, number>>>({});
  const [sleep, setSleep] = useState(false);
  const [alerts, setAlerts] = useState(() => localStorage.getItem("loop.desktop.alerts") !== "off");
  const [follow, setFollow] = useState(() => localStorage.getItem("loop.desktop.follow") !== "off");
  const [notice, setNotice] = useState("");
  const [menu, setMenu] = useState(false);
  const menuRoot = useRef<HTMLDivElement>(null);
  const timer = useRef(0);
  const held = useRef(false);
  const [epoch, setEpoch] = useState(0);
  const companion = mode !== "workbench";
  const active = companion || !!panels.length;
  const notify = (text: string) => {
    setNotice(text);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setNotice(""), 4600);
  };
  const raise = (slot: Slot) => setReveal((prev) => ({ ...prev, [slot]: (prev[slot] ?? 0) + 1 }));
  const widget = (name: Widget) => {
    raise(name);
    setPanels((prev) => (prev.includes(name) ? prev : [...prev, name]));
  };
  const main = () => {
    held.current = false;
    void restoreMain().catch((e) => ctx.toast(String(e), true));
  };
  const changeMode = (next: Mode, nextTab?: Widget) => {
    setMenu(false);
    if (nextTab) setTab(nextTab);
    if (next !== "workbench") raise("companion");
    if (next === "workbench") {
      voice.stop();
      main();
      setSleep(false);
    } else if (companion) {
      if (next !== mode) setSleep(false);
      if (isTauri() && !held.current) {
        held.current = true;
        void getCurrentWindow()
          .hide()
          .catch(() => main());
      }
    }
    setMode(next);
  };
  const fullChat = () => {
    changeMode("workbench");
    ctx.openChat(undefined, "full");
  };
  const chat = useDeskChat(ctx, active, notify, fullChat);
  const { tasks, todos, stale: unavailable, loaded } = useActivity(ctx, active, approval);
  const running = tasks.filter((t) => t.status === "active");
  const autoPhone = useRef<{ phone: string; key: string; existing: Set<string> } | null>(null);
  const [attention, setAttention] = useState<string>();
  const [completed, setCompleted] = useState(false);
  const wasWorking = useRef(false);
  const working = !!running.length || chat.pending;
  const voiceDraft = useRef("");
  const voicePhone = useRef<string | null>(null);
  const voice = useDictation(
    (text, send, timing) => {
      if (voiceDraft.current !== chat.view.draftId) {
        notify("话题已切换，本次听写已停止");
        voice.stop();
        return;
      }
      const draft = chat.view.draft;
      const selected = voicePhone.current;
      const target = selected && ctx.phones.find(p => p.id === selected);
      const safe =
        send &&
        selected === phone && (!selected || !!target) &&
        !draft.trim() &&
        !chat.view.files.length &&
        !chat.view.sending &&
        !chat.question &&
        !approval &&
        !chat.view.importing;
      if (safe) {
        const source = voiceDraft.current;
        void chat.send(text, { timing, phone: target || undefined }).then((id) => {
          if (id && voiceDraft.current === source) voiceDraft.current = "thread." + id;
        });
      } else {
        setDraft([draft, text].filter(Boolean).join(" "));
        if (send) notify("已保留在草稿，请核对后手动发送");
        if (mode === "orb") changeMode("capsule");
        else if (!companion) widget("chat");
        else setTab("chat");
      }
    },
    (text) => {
      notify(text);
      if (mode === "orb") changeMode("capsule");
    },
    () => {
      // Only a manually opened preview may change the target between utterances.
      if (phone && !autoPhone.current) voicePhone.current = phone;
      const id = voicePhone.current;
      if (id && id === phone && isTauri() && !ctx.taken.includes(id) && voiceDraft.current === chat.view.draftId) {
        void invoke("desktop_prepare_phone", { phoneId: id }).catch(() => {});
      }
    },
  );
  const urgent = todos.find((t) => t.approval || t.key === attention);
  const phase = phaseFor({
    listening: voice.listening,
    sleeping: sleep,
    pending: chat.pending && !urgent,
    attention: !!todos.length,
    running: !!running.length && !urgent,
    completed: completed && !urgent,
  });
  const status =
    phase === "attention"
      ? (urgent ?? todos[0]).title
      : phase === "running"
        ? running[0].title
        : phase === "idle"
          ? "随时可以问 Loop"
          : phaseNames[phase];
  const failed = stale || unavailable;
  const dismiss = (slot: Slot) => {
    if (slot === "companion") changeMode("workbench");
    else setPanels((prev) => prev.filter((w) => w !== slot));
    if (voice.listening) voice.stop();
  };
  useEffect(() => {
    onActive(active);
    if (!active) voice.stop();
  }, [active, onActive]);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (held.current) void restoreMain();
    },
    [],
  );
  useEffect(() => {
    if (!menu) return;
    const outside = (e: Event) => {
      if (!menuRoot.current?.contains(e.target as Node)) setMenu(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setMenu(false);
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape, true);
    };
  }, [menu]);
  useEffect(() => {
    if (!active || failed) {
      wasWorking.current = false;
      setCompleted(false);
      return;
    }
    if (working) {
      wasWorking.current = true;
      setCompleted(false);
      return;
    }
    if (wasWorking.current) {
      wasWorking.current = false;
      setCompleted(true);
      const t = setTimeout(() => setCompleted(false), 2800);
      return () => clearTimeout(t);
    }
  }, [active, working, failed]);

  const previous = useRef<string[] | undefined>(undefined);
  const alertIds = todos.map((t) => t.key);
  useEffect(() => {
    if (active && !loaded) return;
    const before = previous.current;
    previous.current = active ? alertIds : undefined;
    if (!active || !alerts || sleep || failed || !before) return;
    const fresh = alertIds.find((id) => !before.includes(id));
    if (fresh) {
      setAttention(fresh);
      if (mode === "sidebar") {
        if (tab !== "chat" || (!chat.view.draft && !chat.view.files.length && !voice.listening)) setTab("todo");
        raise("companion");
      } else widget("todo");
    }
  }, [active, loaded, alerts, sleep, failed, JSON.stringify(alertIds)]);

  // Track task identities, not the first busy phone. Starting a second task
  // must not replace an explicitly opened preview or close a manual takeover.
  const actors = running.filter((t) => t.phone).map((t) => ({ key: t.key, phone: t.phone! }));
  const previousWork = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (active && (!loaded || failed)) return;
    const enabled = companion && follow && !sleep && ctx.phoneDisplay === "floating";
    const before = previousWork.current;
    previousWork.current = enabled ? new Set(actors.map((t) => t.key)) : null;
    const owned = autoPhone.current;
    if (owned && (phone !== owned.phone || ctx.taken.includes(owned.phone))) {
      autoPhone.current = null;
    }
    if (phone && phone !== autoPhone.current?.phone) return;
    const waiting =
      owned &&
      (tasks.some((t) => t.key === owned.key && t.status === "waiting") ||
        todos.some((t) => t.phone === phone && !owned.existing.has(t.key)));
    const next = enabled && before && actors.find((t) => !before.has(t.key) && !ctx.taken.includes(t.phone));
    if (next && !waiting) {
      autoPhone.current = { ...next, existing: new Set(alertIds) };
      openPhone(next.phone);
    } else if (phone && !waiting && (!enabled || !actors.some((t) => t.key === owned?.key))) {
      autoPhone.current = null;
      closePhone();
    }
  }, [
    active,
    loaded,
    JSON.stringify(actors),
    JSON.stringify(tasks.filter((t) => t.status === "waiting").map((t) => t.key)),
    phone,
    follow,
    companion,
    sleep,
    ctx.phoneDisplay,
    ctx.taken,
    failed,
    JSON.stringify(alertIds),
  ]);

  const openChat = () => {
    if (mode === "sidebar") {
      setTab("chat");
      raise("companion");
    } else widget("chat");
  };
  const action = (slot: Slot, a: Request) => {
    if ("draftId" in a && a.draftId !== chat.view.draftId) {
      notify("话题已切换，请重新操作");
      return;
    }
    const find = (key: string) => [...tasks, ...todos].find((t) => t.key === key);
    switch (a.type) {
      case "mode":
        return changeMode(a.mode, a.tab);
      case "tab":
        setTab(a.tab);
        return;
      case "widget":
        return widget(a.panel);
      case "close":
        return dismiss(slot);
      case "refresh":
        return ctx.refresh();
      case "sleep":
        voice.stop();
        setSleep(!sleep);
        return;
      case "alerts":
        localStorage.setItem("loop.desktop.alerts", alerts ? "off" : "on");
        setAlerts(!alerts);
        return;
      case "follow":
        localStorage.setItem("loop.desktop.follow", follow ? "off" : "on");
        setFollow(!follow);
        return;
      case "error":
        return notify(a.text);
      case "voice":
      case "handsFree":
        setSleep(false);
        voiceDraft.current = chat.view.draftId;
        voicePhone.current = phone;
        void voice.toggle(a.type === "handsFree");
        return;
      case "edit":
        setDraft(a.text);
        return;
      case "queue":
        return void queueAction(a.key, a.action);
      case "send":
        return void chat.send(a.text);
      case "remove":
        return changeDraft(a.draftId, (paths) => paths.filter((p) => p !== a.path));
      case "pick":
        return void chat.pick();
      case "drop": {
        const item = a.item ? find(a.item) : undefined;
        if (a.item && !item) return notify("任务状态已变化，请重新选择");
        const target = item ? chat.openTask(item) : a.draftId;
        if ("paths" in a.payload) chat.add(a.payload.paths, target);
        else void deliver(ctx, a.payload, ["draft"], target);
        if (item || slot !== "chat") openChat();
        return;
      }
      case "thread":
        voice.stop();
        select(a.id);
        return;
      case "phone":
        autoPhone.current = null;
        if (ctx.phoneDisplay === "embedded") main();
        openPhone(a.id);
        return;
      case "workChat":
        return fullChat();
      case "history":
        main();
        ctx.go({ page: "today", focus: "progress" });
        return;
      case "files":
        main();
        ctx.files("", { mode: "home" });
        return;
      case "item": {
        const t = find(a.key);
        if (!t) return notify("这条任务已更新");
        if (t.approval) {
          changeMode("workbench");
          return;
        }
        if (a.action === "discuss") {
          chat.openTask(t);
          openChat();
          return;
        }
        if (t.row) {
          main();
          ctx.go({ page: "today", focus: "desktop-row-" + t.row });
        } else if (t.run) {
          main();
          ctx.trace(t.run);
        } else if (t.thread) {
          select(t.thread);
          openChat();
        } else if (t.phone) {
          if (ctx.phoneDisplay === "embedded") main();
          openPhone(t.phone);
        }
        return;
      }
    }
  };

  const request = useRef<(target: string) => void>(() => {});
  request.current = (target) => {
    if (widgets.includes(target as Widget)) widget(target as Widget);
    if (forms.includes(target as Form)) changeMode(target as Form);
    if (target === "workbench") changeMode("workbench");
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!e.isComposing && (e.metaKey || e.ctrlKey) && e.shiftKey && e.code === "Space") {
        e.preventDefault();
        request.current("chat");
      }
    };
    const off = isTauri()
      ? getCurrentWindow().listen<string>("loop://desktop-open", (ev) => request.current(ev.payload))
      : undefined;
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      void off?.then((fn) => fn());
    };
  }, []);
  const reset = () => {
    for (const panel of Object.keys(titles) as Panel[]) localStorage.removeItem(keyOf(panel));
    localStorage.removeItem("loop.pip.height");
    if (isTauri()) void emit(resetEvent);
    else setEpoch((x) => x + 1);
    setMenu(false);
    ctx.toast("桌面窗口已回到初始位置");
  };
  const render = (slot: Slot) => {
    const panel = slot === "companion" ? (mode as Form) : slot;
    const state: DesktopState = {
      panel,
      reveal: reveal[slot],
      tab,
      theme: ctx.theme,
      phase,
      status,
      stale: failed,
      loadingTasks: !loaded && !failed,
      sleeping: sleep,
      tasks,
      todos,
      phones: ctx.phones.map(({ id, name, running }) => ({ id, name, running })),
      ...chat.view,
      notice,
      listening: voice.listening,
      handsFree: voice.handsFree,
      voiceInterim: voice.interim,
      voiceLevel: voice.level,
      alerts,
      follow,
    };
    // An orb or status list does not need a copy of conversation contents.
    if (panel === "orb" || panel === "todo" || panel === "tasks" || (panel === "sidebar" && tab !== "chat")) {
      state.messages = [];
      state.queued = [];
      state.topics = [];
      state.files = [];
      state.draft = "";
    }
    if (panel === "orb") {
      state.tasks = [];
      state.phones = [];
    }
    const act = (a: Request) => action(slot, a);
    const close = () => dismiss(slot);
    const fail = (e: unknown) => {
      close();
      main();
      ctx.toast("桌面窗口打开失败：" + String(e), true);
    };
    if (!isTauri())
      return createPortal(
        <div className={"loop desktop-preview " + ctx.theme} onMouseDown={(e) => e.stopPropagation()} key={epoch}>
          <CanvasPanel state={state} act={act} />
        </div>,
        document.body,
        slot,
      );
    return (
      <WindowHost
        key={slot}
        state={state}
        panel={panel}
        act={act}
        close={close}
        fail={fail}
        reveal={reveal[slot]}
        shown={() => {
          if (slot !== "companion") return;
          held.current = true;
          void getCurrentWindow().hide().catch(fail);
        }}
      />
    );
  };
  return (
    <>
      <div ref={menuRoot} className="canvas-menu" data-nodrag="">
        <button
          className="logo canvas-trigger"
          aria-expanded={menu}
          aria-label="Loop 桌面画布"
          title="桌面画布 · 切换形态和窗口"
          onClick={() => setMenu(!menu)}
        >
          <Logo size={20} mood={mood} />
          Loop <Icon name="chevronDown" size={13} />
        </button>
        {menu && (
          <div className="canvas-pop" role="group" aria-label="桌面画布">
            <h3>Loop 形态</h3>
            {(["workbench", ...forms] as Mode[]).map((m, i) => (
              <button key={m} onClick={() => changeMode(m)}>
                <Icon name={i === 0 ? "apps" : i === 1 ? "panelRight" : i === 2 ? "grip" : "spark"} size={17} />
                {formNames[m]}
                {mode === m && <Icon name="check" size={15} />}
              </button>
            ))}
            <hr />
            <h3>独立窗口</h3>
            {widgets.map((w) => (
              <button
                key={w}
                onClick={() => {
                  widget(w);
                  setMenu(false);
                }}
              >
                <Icon name={w === "chat" ? "chat" : w === "tasks" ? "clock" : "today"} size={17} />
                {titles[w]}
                <small>{panels.includes(w) ? "唤起" : w === "chat" ? "Ctrl ⇧ Space" : "打开"}</small>
              </button>
            ))}
            <hr />
            <button onClick={() => action("companion", { type: "alerts" })} aria-pressed={alerts}>
              新待办自动浮现<small>{alerts ? "开" : "关"}</small>
            </button>
            <button onClick={() => action("companion", { type: "follow" })} aria-pressed={follow}>
              执行时展开手机<small>{follow ? "开" : "关"}</small>
            </button>
            <button onClick={reset}>重置窗口位置和尺寸</button>
          </div>
        )}
      </div>
      {companion && render("companion")}
      {panels.map(render)}
    </>
  );
}
