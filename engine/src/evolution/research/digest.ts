import type { AnyTrajectoryEvent } from "../../trajectory/events.ts";

/**
 * 研究摘要（P4）：把一次运行的轨迹压成给研究 worker 看的精简经过。
 * 带步数与字符预算（默认 20 步 / 3600 字），不含截图与控件树原件；被截断时如实标出。
 */

export interface DigestOptions {
  maxSteps?: number;
  maxChars?: number;
  /** 附在摘要末尾的背景（如现有技能列表），截断到 800 字。 */
  background?: string;
}

export interface ResearchDigest {
  text: string;
  app: string | null;
  outcome: string;
  failureTag: string | null;
  stepCount: number;
  truncated: boolean;
}

export const DEFAULT_MAX_STEPS = 20;
export const DEFAULT_MAX_CHARS = 3600;
const MAX_STEP_CHARS = 110;
const MAX_BACKGROUND_CHARS = 800;

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function describeAction(payload: {
  primitive: string;
  args?: unknown;
  target?: { text?: string; content_desc?: string; label?: string } | null;
}): string {
  const target = payload.target;
  const label = target?.text || target?.content_desc || target?.label || "";
  const args = (payload.args ?? {}) as Record<string, unknown>;
  const prim = payload.primitive.replace(/^act\./, "");
  switch (prim) {
    case "tap":
      return `tap「${clip(label, 24)}」`;
    case "input":
      return `input「${clip(String(args["text"] ?? ""), 24)}」`;
    case "launch":
      return `launch ${String(args["package"] ?? "")}`;
    case "swipe":
      return "swipe";
    case "key":
      return `key ${String(args["key"] ?? "")}`;
    default:
      return `${prim}${label ? `「${clip(label, 24)}」` : ""}`;
  }
}

export function buildResearchDigest(
  events: readonly AnyTrajectoryEvent[],
  opts: DigestOptions = {},
): ResearchDigest {
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  let task = "";
  let mode = "";
  let trigger = "";
  let playbookId: string | null = null;
  let app: string | null = null;
  let outcome = "";
  let selfReported = "";
  let failureTag: string | null = null;
  const claims: string[] = [];
  const pages: string[] = [];
  const assist: string[] = [];
  const steps: Array<{ text: string }> = [];
  const byId = new Map<string, { text: string }>();

  for (const e of events) {
    switch (e.type) {
      case "RunStarted":
        task = e.payload.task_text;
        mode = e.payload.mode;
        trigger = e.payload.trigger;
        playbookId = e.payload.playbook_id;
        break;
      case "ObservationTaken":
        if (!app && e.payload.package) app = e.payload.package;
        if (e.payload.activity && !pages.includes(e.payload.activity) && pages.length < 8) pages.push(e.payload.activity);
        break;
      case "ActionRequested": {
        const rec = { text: describeAction(e.payload) };
        steps.push(rec);
        byId.set(e.event_id, rec);
        break;
      }
      case "ActionExecuted": {
        const rec = e.causation_id ? byId.get(e.causation_id) : undefined;
        if (rec) rec.text += e.payload.ok ? " ✓" : ` ✗（${clip(e.payload.error ?? "执行失败", 40)}）`;
        break;
      }
      case "GuardDecided": {
        if (e.causation_id && e.payload.verdict !== "allow") {
          const rec = byId.get(e.causation_id);
          if (rec) rec.text += `（守卫：${e.payload.reason ?? (e.payload.matched_rules.join("、") || "拦截")}）`;
        }
        break;
      }
      case "SubgoalAccepted":
        if (e.payload.claim) claims.push(e.payload.claim);
        break;
      case "AssistanceRequested":
        assist.push(clip(String(e.payload.what ?? ""), 40));
        break;
      case "RunFinished":
        outcome = e.payload.outcome;
        selfReported = e.payload.self_reported;
        failureTag = e.payload.prelim_failure_tag;
        break;
    }
  }

  const header = [
    `任务：${clip(task, 160) || "（未知）"}`,
    `App：${app ?? "未知"}${pages.length ? `；页面：${pages.join(" → ")}` : ""}`,
    `结果：${outcome || "未知"}（自报 ${selfReported || "unknown"}${failureTag ? `；失败标签 ${failureTag}` : ""}${playbookId ? `；playbook ${playbookId}` : ""}）；模式 ${mode || "未知"}${trigger ? `；触发 ${trigger}` : ""}`,
    ...(claims.length ? [`完成说明：${clip(claims.join("；"), 160)}`] : []),
    ...(assist.length ? [`请求协助：${assist.join("；")}`] : []),
  ];
  const background = opts.background ? clip(opts.background, MAX_BACKGROUND_CHARS) : "";
  const total = steps.length;
  const stepLines: string[] = [];
  for (let i = 0; i < Math.min(total, maxSteps); i++) stepLines.push(`${i + 1}. ${clip(steps[i]!.text, MAX_STEP_CHARS)}`);
  if (total > maxSteps) stepLines.push(`……其余 ${total - maxSteps} 步省略`);

  const assemble = (lines: string[], note: string, trunc: boolean): string => {
    const parts = [...header, `经过（共 ${total} 步${note}）：`, ...lines];
    if (trunc) parts.push("……（按预算截断）");
    if (background) parts.push("", background);
    return parts.join("\n");
  };

  let truncated = total > maxSteps;
  let text = assemble(stepLines, truncated ? "，按步数上限截断" : "", false);
  while (text.length > maxChars && stepLines.length > 0) {
    truncated = true;
    stepLines.pop();
    text = assemble(stepLines, "，按预算截断", true);
  }
  if (text.length > maxChars) {
    truncated = true;
    text = text.slice(0, maxChars);
  }
  return { text, app, outcome, failureTag, stepCount: total, truncated };
}
