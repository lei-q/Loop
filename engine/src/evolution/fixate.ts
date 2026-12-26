import { playbookVersion } from "../knowledge/revision.ts";
import { createHash } from "node:crypto";
import { playbookState, type Playbook } from "../knowledge/playbook.ts";
import type { KnowledgeStore } from "../knowledge/store.ts";
import {
  MAX_DESC_CHARS,
  MAX_NAME_CHARS,
  MAX_SKILL_STEPS,
  normalizeSkillContent,
  serializeSkillContent,
  type SkillContent,
} from "../skills/content.ts";
import type { SkillActor, SkillDependency, SkillManager } from "../skills/manager.ts";
import type { SkillStep } from "../skills/sandbox.ts";
import { contentVersion } from "../skills/skill-port.ts";

/**
 * 固化（P3）：把一条**可信**流程变成技能候选。
 *
 * 步骤只保留声明式动作（原语 + args + 文字/描述/资源 ID 定位），坐标不进入技能；
 * 新技能由系统创建（createdBy=agent），初始状态是 candidate，第一次使用成功后才变成 active。
 * 同一条流程重复固化是幂等的：技能已存在且内容版本相同就直接返回。
 */

export function stepsFromPlaybook(
  steps: readonly {
    from?: string;
    to?: string;
    action: {
      primitive: string;
      args?: Record<string, unknown>;
      target?: { text?: string; content_desc?: string; resource_id?: string } | null;
    };
  }[],
): SkillStep[] {
  return steps.map((s) => {
    const a = s.action;
    const t = a.target;
    const locator: Record<string, string> = {};
    if (t?.text) locator["text"] = t.text;
    if (t?.content_desc) locator["content_desc"] = t.content_desc;
    if (t?.resource_id) locator["resource_id"] = t.resource_id;
    const args = a.args && Object.keys(a.args).length > 0 ? a.args : undefined;
    const step: SkillStep = { primitive: a.primitive };
    if (s.from && s.to) {
      step.from = s.from;
      step.to = s.to;
    }
    if (args) step.args = args;
    if (Object.keys(locator).length > 0) step.target = locator;
    return step;
  });
}

export interface Fixation {
  id: string;
  content: SkillContent;
  dependency: SkillDependency;
}

/** 由可信流程算出要固化的技能（不落盘）；失败返回错误说明。 */
export function fixatedSkill(knowledge: KnowledgeStore, playbookId: string, now: number, fragment?: Playbook): Fixation | { error: string } {
  const pb = fragment ?? knowledge.playbook(playbookId);
  if (!pb) return { error: `知识库里没有流程 ${playbookId}` };
  if (playbookState(pb, now) !== "trusted") return { error: "只有可信流程可以固化为技能" };
  const all = stepsFromPlaybook(pb.steps);
  if (all.length === 0) return { error: "流程没有可执行的步骤" };
  if (all.length > MAX_SKILL_STEPS) return { error: `流程步骤超过 ${MAX_SKILL_STEPS} 步，暂不固化` };
  const appTail = (pb.app.split(".").filter(Boolean).pop() ?? "app").replace(/[^a-z0-9_]/gi, "").toLowerCase() || "app";
  const hash = createHash("sha256")
    .update(`${pb.app}|${pb.template}|${JSON.stringify(all)}`)
    .digest("hex")
    .slice(0, 8);
  const id = `fix.${appTail}.${hash}`;
  const content: SkillContent = {
    name: `固化流程：${pb.template}`.slice(0, MAX_NAME_CHARS),
    description: `由可信流程固化（${pb.app}，${all.length} 步）`.slice(0, MAX_DESC_CHARS),
    app: pb.app,
    notes: `任务模板：${pb.template}\n来源流程：${pb.id}\n步骤：${pb.steps.length} 步（坐标不入技能，按文字定位）`,
    steps: all,
  };
  return { id, content, dependency: { playbookId: pb.id, version: playbookVersion(pb), sources: pb.sources ?? [pb.id] } };
}

function contentOfVersion(content: SkillContent): string {
  const norm = normalizeSkillContent(content);
  return contentVersion(serializeSkillContent(norm));
}

/** 固化一条可信流程到技能库（新技能为候选，createdBy=agent）。 */
export function fixatePlaybook(
  manager: SkillManager,
  knowledge: KnowledgeStore,
  playbookId: string,
  ctx: { now: number; actor?: SkillActor; fragment?: Playbook },
): { ok: boolean; id?: string; version?: string; error?: string; existing?: boolean } {
  const built = fixatedSkill(knowledge, playbookId, ctx.now, ctx.fragment);
  if ("error" in built) return { ok: false, error: built.error };
  const existing = manager.get(built.id);
  if (existing) {
    // 内容版本相同：幂等；不同：说明流程变了，留给人处理（不悄悄覆盖）
    if (existing.version === contentOfVersion(built.content)) return { ok: true, id: built.id, existing: true };
    return { ok: false, error: `技能 ${built.id} 已存在且内容不同，请先归档再固化` };
  }
  const r = manager.apply([{ op: "create", id: built.id, content: built.content, dependency: built.dependency }], { now: ctx.now, actor: ctx.actor ?? "agent" });
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, id: built.id, ...(r.version ? { version: r.version } : {}) };
}
