import type { SkillStep } from "../skills/sandbox.ts";
import type { SkillContent } from "../skills/content.ts";
import type { TargetElement } from "../trajectory/events.ts";
import type { Observation, PlannedAction, Planner, PlannerView, Step } from "./loop.ts";
import { isParamToken, paramIndexOf, templateOf } from "../knowledge/playbook.ts";
import { swipePixels } from "./playbook-planner.ts";

/**
 * 技能规划器（P3）：把一条技能的声明式步骤接到执行路径上。
 *
 * 与 playbook 回放不同，技能步骤没有页面节点（from/to），只靠文字 / 描述定位当前屏幕上的控件：
 * - 每一步发出前在当前屏幕元素里唯一定位目标；找不到、有多个或控件禁用，就记走偏交给内层模型接手；
 * - 上一步执行失败或被守卫拦下，同样交给内层；
 * - 每一步的 `via_skill` 写进动作请求（轨迹里能查到它是哪个技能的第几步），运行结束后据此回写使用统计；
 * - 步骤走完后交给内层模型判断任务是否完成（与 PlaybookPlanner 一致）。
 * 动作照常经原语网关与守卫，技能不能绕过任何审查。
 */
export interface SkillForRun {
  id: string;
  version: string;
  content: SkillContent;
}

export class SkillPlanner implements Planner {
  private readonly skill: SkillForRun;
  private readonly inner: Planner;
  private readonly applies: (subgoalId: string) => boolean;
  private cursor = 0;
  private deviation: { step: number; reason: string } | null = null;
  private handedOver = false;
  private lastWasOurs = false;

  constructor(opts: { skill: SkillForRun; inner: Planner; applies?: (subgoalId: string) => boolean }) {
    this.skill = opts.skill;
    this.inner = opts.inner;
    this.applies = opts.applies ?? (() => true);
  }

  /** 走偏的位置与原因；没走偏为 null。 */
  get deviationInfo(): { step: number; reason: string } | null {
    return this.deviation;
  }

  async next(view: PlannerView): Promise<Step> {
    if (!this.applies(view.subgoal.id)) return this.inner.next(view);
    if (!this.deviation && this.lastWasOurs) {
      const failed =
        view.lastExecution && !view.lastExecution.ok
          ? `第 ${this.cursor} 步执行失败：${view.lastExecution.error ?? "原因未知"}`
          : view.lastDecision?.verdict === "block"
            ? `第 ${this.cursor} 步被守卫拦下`
            : null;
      if (failed) this.deviation = { step: this.cursor, reason: failed };
    }
    this.lastWasOurs = false;

    if (!this.deviation && this.cursor < this.skill.content.steps.length) {
      const o = view.observation;
      const app = this.skill.content.app;
      if (app && o.package !== app) {
        this.deviation = { step: this.cursor + 1, reason: `当前前台不是技能适用的 app（${app}）` };
      } else {
        const step = this.skill.content.steps[this.cursor]!;
        const resolved = resolveStep(step, o, this.skill, view.task.taskText);
        if ("reason" in resolved) {
          this.deviation = { step: this.cursor + 1, reason: resolved.reason };
        } else {
          this.cursor++;
          this.lastWasOurs = true;
          return { kind: "act", action: resolved.action };
        }
      }
    }

    let note: string | null = null;
    if (!this.handedOver) {
      this.handedOver = true;
      note = this.deviation
        ? `已按技能「${this.skill.content.name}」执行到第 ${this.deviation.step} 步时停下（${this.deviation.reason}），接下来由你接手`
        : `已按技能「${this.skill.content.name}」执行完全部 ${this.cursor} 步。先判断任务是否已经完成：要的信息若已在屏幕上，直接 done 并在 reason 里写出；只有确实还没完成才继续操作`;
    }
    return this.inner.next(note ? { ...view, feedback: view.feedback ? `${note}；${view.feedback}` : note } : view);
  }
}

function resolveStep(step: SkillStep, o: Observation, skill: SkillForRun, task: string): { action: PlannedAction } | { reason: string } {
  const t = step.target ?? null;
  let target: TargetElement | null = null;
  if (t) {
    if (t.resource_id && !t.text && !t.content_desc) {
      return { reason: "技能这一步只带资源 ID 定位，当前屏幕元素里没有资源 ID，无法定位" };
    }
    const label = t.text ?? t.content_desc ?? "";
    const matches = (o.elements ?? []).filter(
      (e) =>
        (!t.text || (!e.labelFromChildren && e.text === t.text)) &&
        (!t.content_desc || e.desc === t.content_desc),
    );
    if (matches.length === 0) return { reason: `屏幕上找不到「${label}」` };
    if (matches.length > 1) return { reason: `屏幕上有多个「${label}」，无法唯一定位` };
    if (matches[0]!.enabled === false) return { reason: `「${label}」当前不可点` };
    target = {
      ...(t.text ? { text: t.text } : {}),
      ...(t.content_desc ? { content_desc: t.content_desc } : {}),
      ...(t.resource_id ? { resource_id: t.resource_id } : {}),
      bounds: matches[0]!.bounds,
    };
  }
  let args: Record<string, unknown> = { ...(step.args ?? {}) };
  if (step.primitive === "act.input" && isParamToken(args["text"])) {
    const value = templateOf(task).params[paramIndexOf(args["text"])];
    if (!value) return { reason: "本次任务缺少对应输入参数" };
    args["text"] = value;
  }
  if (step.primitive === "act.swipe") {
    const px = swipePixels(args, o.screen);
    if (!px) return { reason: "这一屏拿不到屏幕尺寸，滑动没法照技能做" };
    args = px;
  }
  return {
    action: {
      primitive: step.primitive,
      channel: target ? "L1" : "L0",
      args,
      target,
      targetKey: null,
      inverse: null,
      intent: {
        content: typeof args["text"] === "string" ? args["text"] : (target?.text ?? target?.content_desc ?? ""),
        target: "",
        location: `${o.package}/${o.activity ?? ""}`,
      },
      via_skill: { skill_id: skill.id, version: skill.version },
    },
  };
}
