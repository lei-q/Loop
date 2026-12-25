import { invoke } from "./transport";
import type { Discussion } from "./operations";

export interface Work {
  distribution?: import("../../spaces/sdk").Distribution;
  id: string;
  accountId: string;
  phoneId: string;
  handle: string;
  platform: string;
  source: string;
  space: string;
  parent: string;
  state: string;
  revision: number;
  topic: string;
  evidence: string;
  brief: string;
  mode: string;
  instructions: string;
  files: string[];
  title: string;
  body: string;
  tags: string;
  suggestedAt?: number | null;
  contentId?: string | null;
  draftId?: string | null;
  taskId?: string | null;
  threadId: string;
  creationThreadId?: string;
  runId: string;
  plannedAt?: number | null;
  submittedAt?: number | null;
  trial?: string | null;
  researchId?: string | null;
  verification: string;
  candidate: string;
  metrics: { at: number; likes: number; saves: number; comments: number; source: string }[];
  lesson: string;
  error: string;
  feedback: string;
  history: { at: number; state: string; note: string }[];
  updatedAt: number;
  snoozeUntil: number;
}
export type PlanSettings = {
  accountId: string;
  revision: number;
  goal: string;
  focus: string;
  enabled: boolean;
  hours: number;
  collect: boolean;
  research?: boolean;
  researchWeb?: boolean;
  target?: number | null;
};
export type Plan = PlanSettings & {
  phoneId: string;
  handle: string;
  strategy: string;
  failures: number;
  reason: string;
  nextAt: number;
  lastRun: string;
  startedAt: number;
  baseline: number | null;
};
export type Review = {
  id: string;
  accountId: string;
  goal: string;
  at: number;
  nextAt: number;
  readAt?: number | null;
  label: string;
  target?: number | null;
  fresh?: boolean;
  value: number | null;
  delta: number | null;
  baseline: number | null;
  strategy: string;
  action: string;
  runId: string;
};
export interface Board {
  monitor?: boolean;
  devices?: { id: string; name: string }[];
  work: Work[];
  plans: Plan[];
  reviews: Review[];
}
export const phase: Record<string, string> = {
  idea: "内容建议",
  waiting: "等待配合",
  generating: "正在起草",
  review: "待审核",
  approved: "待授权发布",
  preparing: "正在传送素材",
  queued: "等待执行结果",
  verify: "待核实公开",
  tracking: "跟踪中",
  reviewed: "已复盘",
  failed: "需核查",
  declined: "本次未采纳",
  strategy: "策略建议",
  alert: "异常提醒",
  followup: "待补充效果",
  closed: "已结束",
};
export function stamp(t?: number | null) {
  if (!t) return "暂无";
  const d = new Date(t);
  const week = ["日", "一", "二", "三", "四", "五", "六"];
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 周${week[d.getDay()]} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
export function discussion(w: Work): Discussion {
  return {
    key: "cycle:" + w.id,
    threadId: w.threadId || undefined,
    title: w.handle + " · " + (w.title || w.topic),
    accountId: w.accountId,
    evidence: [
      w.platform + " · " + phase[w.state],
      w.topic,
      w.evidence,
      w.instructions,
      w.brief,
      w.files.join("、"),
      w.title,
      w.body,
      w.tags,
      w.verification,
      w.error,
      w.lesson,
      ...w.history.slice(-5).map((h) => stamp(h.at) + " " + h.note),
    ]
      .filter(Boolean)
      .join("\n"),
    prompt: "请结合账号目标、已有素材和这条工作的依据，给我一个值得尝试的选题和验证方法。先讨论，不执行操作。",
  };
}
const ref = (w: Work) => ({ id: w.id, revision: w.revision });
export const cycle = {
  act: (w: Work, action: string, fields: Record<string, unknown> = {}) =>
    invoke<Work>("loop_cycle_act", { change: { ...ref(w), action, ...fields } }),
  history: (accountId: string) => invoke<Work[]>("loop_cycle_history", { accountId }),
  generate: (w: Work) => invoke<Work>("loop_cycle_generate", ref(w)),
  plan: (settings: PlanSettings) => invoke<Plan>("loop_cycle_plan", { settings }),
  preview: (w: Work, index: number) => invoke<string>("loop_cycle_preview", { id: w.id, index }),
  schedule: (w: Work, at: number | null) =>
    invoke<{ plannedAt: number }>("loop_cycle_schedule", { ...ref(w), at }),
  seed: (w: Work) => invoke<Work>("loop_cycle_seed", ref(w)),
  signal: (space: string, accountId: string, key: string, kind: string, title: string, evidence: string) =>
    invoke<Work>("loop_cycle_signal", { space, accountId, key, kind, title, evidence }),
  async upload(w: Work, file: File) {
    if (!file.size || file.size > 8 * 1024 * 1024) throw Error("请选择 8 MB 以内的 JPG 或 PNG 图片");
    let token: string | undefined;
    const step = 72 * 1024;
    for (let offset = 0; offset < file.size; offset += step) {
      const bytes = new Uint8Array(await file.slice(offset, offset + step).arrayBuffer());
      let raw = "";
      for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
      const result = await invoke<{ token?: string; work?: Work }>("loop_cycle_upload", {
        part: { ...ref(w), name: file.name, size: file.size, token, offset, data: btoa(raw) },
      });
      if (result.work) return result.work;
      if (!result.token) break;
      token = result.token;
    }
    throw Error("图片上传未完成，请重试");
  },
};

// Original, editable topic artwork. Never synthesize a photograph as evidence.
export async function cover(w: Work) {
  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  canvas.height = 1440;
  const g = canvas.getContext("2d");
  if (!g) throw Error("无法制作封面，请补充图片");
  g.fillStyle = "#faf4e7";
  g.fillRect(0, 0, 1080, 1440);
  g.fillStyle = "#ed6a40";
  g.beginPath();
  g.arc(920, 1260, 335, 0, Math.PI * 2);
  g.fill();
  g.strokeStyle = "#173e36";
  g.lineWidth = 5;
  for (let n = 0; n < 5; n++) {
    g.beginPath();
    g.arc(868, 1208, 120 + n * 34, 0, Math.PI * 2);
    g.stroke();
  }
  g.fillStyle = "#173e36";
  g.fillRect(88, 100, 116, 12);
  g.font = "500 40px sans-serif";
  g.fillText(w.handle, 88, 198, 840);
  const chars = Array.from(w.topic.trim());
  const size = Math.max(51, Math.min(124, Math.floor(892 / Math.ceil(Math.sqrt(chars.length * 1.18)))));
  g.font = "bold " + size + "px sans-serif";
  let y = 395,
    line = "";
  for (const c of chars) {
    if (g.measureText(line + c).width > 895 || c === "\n") {
      g.fillText(line, 88, y);
      line = "";
      y += size * 1.34;
    }
    if (y > 1040) throw Error("选题较长，请缩短封面文字或提供图片");
    if (c !== "\n") line += c;
  }
  g.fillText(line, 88, y);
  const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, "image/jpeg", 0.94));
  if (!blob) throw Error("无法制作封面，请补充图片");
  return new File([blob], "选题封面.jpg", { type: "image/jpeg" });
}
