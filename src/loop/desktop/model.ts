import type { Payload } from "../ui/fileDrag";
import type { Panel } from "./layout";
import type { Ctx } from "../LoopApp";

export type Form = "orb" | "capsule" | "sidebar";
export type Widget = "chat" | "tasks" | "todo";
export type Slot = "companion" | Widget;
export type Mode = "workbench" | Form;
export type Phase = "idle" | "listening" | "thinking" | "running" | "attention" | "complete" | "sleep";
export const forms: Form[] = ["sidebar", "capsule", "orb"];
export const widgets: Widget[] = ["chat", "tasks", "todo"];
export const formNames: Record<Mode, string> = {
  workbench: "工作台",
  sidebar: "侧边栏",
  capsule: "悬浮胶囊",
  orb: "生命体",
};
export const phaseNames: Record<Phase, string> = {
  idle: "待命",
  listening: "正在聆听",
  thinking: "正在思考",
  running: "执行中",
  attention: "需要你",
  complete: "已完成",
  sleep: "休眠中",
};
export interface Item {
  key: string;
  title: string;
  detail?: string;
  status: "active" | "waiting" | "paused" | "queued" | "done" | "failed" | "stopped";
  phone?: string;
  thread?: string;
  run?: string;
  row?: string;
  approval?: boolean;
  steps?: number;
}
export type Line = { id: string; role: "user" | "loop"; text: string; files?: string[]; detail?: boolean };
export type DesktopState = {
  theme: Ctx["theme"];
  panel: Exclude<Panel, "phone">;
  tab: Widget;
  phase: Phase;
  status: string;
  reveal?: number;
  stale: boolean;
  loadingTasks: boolean;
  sleeping: boolean;
  tasks: Item[];
  todos: Item[];
  phones: { id: string; name: string; running?: string | null }[];
  topic: string;
  topics: { id: string; title: string }[];
  draft: string;
  draftId: string;
  files: string[];
  importing: boolean;
  messages: Line[];
  sending: boolean;
  queued: import("../pages/chatStore").QueuedMessage[];
  listening: boolean;
  handsFree: boolean;
  voiceInterim: string;
  voiceLevel: number;
  notice?: string;
  follow: boolean;
  alerts: boolean;
};
export type Request =
  | { type: "mode"; mode: Mode; tab?: Widget }
  | { type: "widget"; panel: Widget }
  | { type: "tab"; tab: Widget }
  | { type: "phone"; id: string }
  | { type: "thread"; id: string }
  | { type: "edit" | "send"; draftId: string; text: string }
  | { type: "queue"; draftId: string; key: string; action: "insert" | "remove" }
  | { type: "drop"; payload: Payload; draftId: string; item?: string }
  | { type: "remove"; path: string; draftId: string }
  | { type: "item"; key: string; action: "inspect" | "discuss" }
  | { type: "error"; text: string }
  | {
      type:
        | "voice"
        | "handsFree"
        | "sleep"
        | "close"
        | "refresh"
        | "pick"
        | "workChat"
        | "history"
        | "follow"
        | "alerts"
        | "files";
    };

export function phaseFor(s: {
  listening: boolean;
  sleeping: boolean;
  pending: boolean;
  attention: boolean;
  running: boolean;
  completed: boolean;
}): Phase {
  if (s.sleeping) return "sleep";
  if (s.listening) return "listening";
  if (s.pending) return "thinking";
  if (s.running) return "running";
  if (s.completed) return "complete";
  return s.attention ? "attention" : "idle";
}

// Never interpret ordinary dictation as a command. Even in hands-free mode,
// sending needs a wake word and a spoken terminator in the same utterance.
export function utterance(text: string, handsFree: boolean) {
  const raw = text.trim();
  const wake = /^(?:hey\s*)?(?:loop|路普|露普|卢普|噜普)[，。,:：\s]*/i;
  if (!handsFree) return { type: "draft" as const, text: raw };
  if (!wake.test(raw)) return { type: "ignore" as const };
  const body = raw.replace(wake, "").replace(/[。！!，,.\s]+$/u, "");
  if (/^(退出|停止聆听|关闭麦克风|休眠)$/.test(body)) return { type: "stop" as const };
  if (!body) return { type: "ignore" as const };
  if (/(?:不要|别|不|取消|暂缓|禁止|不许|不能|无需|停止)\s*发送$/u.test(body))
    return { type: "draft" as const, text: body };
  const message = body.replace(/[，,。\s]*发送$/u, "").trim();
  return message && body.endsWith("发送")
    ? { type: "send" as const, text: message }
    : { type: "draft" as const, text: body };
}
