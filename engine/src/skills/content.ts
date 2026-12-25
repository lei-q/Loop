import type { SkillStep } from "./sandbox.ts";

/**
 * 技能内容（P3，对照 Hermes 的 SKILL.md）：说明层 + 可执行步骤。
 * 说明层（name / description / app / notes）进规划提示词；步骤仍由 SkillSandbox 按白名单原语执行。
 * 版本由整个内容的哈希推出（沿用 contentVersion）。
 */

export interface SkillContent {
  name: string;
  description: string;
  app: string | null;
  /** 说明正文：何时用、步骤要点、坑。 */
  notes: string;
  steps: SkillStep[];
}

/** 允许写进技能步骤的原语（技能只能组合这些动作原语，不能碰守卫、设备直连或 host.*）。 */
export const ALLOWED_SKILL_PRIMITIVES: readonly string[] = [
  "act.tap",
  "act.input",
  "act.clear_input",
  "act.key",
  "act.back",
  "act.home",
  "act.launch",
  "act.swipe",
  "act.wait",
  "act.deeplink",
  "act.force_stop",
];

export const MAX_SKILL_STEPS = 40;
export const MAX_NAME_CHARS = 60;
export const MAX_DESC_CHARS = 200;
export const MAX_NOTES_CHARS = 2000;
export const MAX_STEP_ARGS_CHARS = 400;
export const MAX_FILE_CHARS = 8000;

const SKILL_ID = /^[a-z][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)+$/;
const APP_ID = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;

export function isValidSkillId(id: string): boolean {
  return typeof id === "string" && id.length <= 64 && SKILL_ID.test(id);
}

/** 校验技能内容；通过返回 null，否则返回问题说明。 */
export function validateSkillContent(c: SkillContent): string | null {
  if (!c || typeof c !== "object") return "技能内容必须是对象";
  if (typeof c.name !== "string" || !c.name.trim()) return "技能名称不能为空";
  if (c.name.length > MAX_NAME_CHARS) return `技能名称超过 ${MAX_NAME_CHARS} 字`;
  if (/[\r\n]/.test(c.name)) return "技能名称不能换行";
  if (typeof c.description !== "string" || !c.description.trim()) return "技能说明不能为空";
  if (c.description.length > MAX_DESC_CHARS) return `技能说明超过 ${MAX_DESC_CHARS} 字`;
  if (c.app !== null && (typeof c.app !== "string" || !APP_ID.test(c.app))) return "适用 app 必须是合法包名或留空";
  if (typeof c.notes !== "string") return "技能正文必须是文本";
  if (c.notes.length > MAX_NOTES_CHARS) return `技能正文超过 ${MAX_NOTES_CHARS} 字`;
  if (!Array.isArray(c.steps)) return "步骤必须是数组";
  if (c.steps.length > MAX_SKILL_STEPS) return `步骤超过 ${MAX_SKILL_STEPS} 步`;
  for (let i = 0; i < c.steps.length; i++) {
    const s = c.steps[i] as SkillStep | undefined;
    if (!s || typeof s !== "object") return `第 ${i + 1} 步不是对象`;
    if (s.from !== undefined || s.to !== undefined) {
      if (!c.app || typeof s.from !== "string" || !s.from.trim() || typeof s.to !== "string" || !s.to.trim()) {
        return `第 ${i + 1} 步缺少应用或完整的起止页`;
      }
      const previous = c.steps[i - 1];
      if (previous?.to && previous.to !== s.from) return `第 ${i + 1} 步起点与上一步终点不符`;
    }
    if (typeof s.primitive !== "string" || !ALLOWED_SKILL_PRIMITIVES.includes(s.primitive)) {
      return `第 ${i + 1} 步的原语 ${String(s.primitive)} 不在技能白名单内`;
    }
    if (s.args !== undefined && (typeof s.args !== "object" || s.args === null || Array.isArray(s.args))) {
      return `第 ${i + 1} 步的 args 必须是对象`;
    }
    if (s.args && JSON.stringify(s.args).length > MAX_STEP_ARGS_CHARS) return `第 ${i + 1} 步的 args 太长`;
    if (s.target !== undefined && s.target !== null && (typeof s.target !== "object" || Array.isArray(s.target))) {
      return `第 ${i + 1} 步的 target 必须是对象或 null`;
    }
  }
  return null;
}

/** 规范化技能内容（去首尾空白，字段齐全）。 */
export function normalizeSkillContent(partial: Partial<SkillContent> & { name: string; description: string }): SkillContent {
  return {
    name: partial.name.trim(),
    description: partial.description.trim(),
    app: partial.app ?? null,
    notes: partial.notes ?? "",
    steps: partial.steps ?? [],
  };
}

export function serializeSkillContent(c: SkillContent): string {
  return JSON.stringify({ name: c.name, description: c.description, app: c.app, notes: c.notes, steps: c.steps });
}

/** 固化的技能在 notes 里记下来源任务模板（`任务模板：…`）；没有就是手工技能。 */
export function skillTemplate(c: SkillContent): string | null {
  const m = /^任务模板：(.*)$/m.exec(c.notes);
  const t = m?.[1]?.trim();
  return t ? t : null;
}

/** 解析技能内容：P3 对象格式，或旧内置格式（步骤数组）。 */
export function parseSkillContent(raw: string): SkillContent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("技能内容不是合法 JSON");
  }
  if (Array.isArray(parsed)) return { name: "", description: "", app: null, notes: "", steps: parsed as SkillStep[] };
  if (typeof parsed !== "object" || parsed === null) throw new Error("技能内容格式不对");
  const o = parsed as Record<string, unknown>;
  return {
    name: typeof o["name"] === "string" ? o["name"] : "",
    description: typeof o["description"] === "string" ? o["description"] : "",
    app: typeof o["app"] === "string" ? o["app"] : null,
    notes: typeof o["notes"] === "string" ? o["notes"] : "",
    steps: Array.isArray(o["steps"]) ? (o["steps"] as SkillStep[]) : [],
  };
}

const PATH_SEG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 支持文件路径：只允许 `references/…` 或 `templates/…` 下的普通文件名。 */
export function isValidSupportPath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0 || path.length > 120) return false;
  if (path.includes("\\") || path.startsWith("/")) return false;
  const segs = path.split("/");
  if (segs.length !== 2) return false;
  if (segs[0] !== "references" && segs[0] !== "templates") return false;
  return PATH_SEG.test(segs[1]!);
}
