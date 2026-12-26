import { acceptsEnvironment, type VerifiedEnvironment } from "../knowledge/revision.ts";
import { layoutOf } from "../shared/page-features.ts";
import { resolveLocator } from "./locator.ts";
import { isParamToken, paramIndexOf, templateOf } from "../knowledge/playbook.ts";
import type { SkillStep } from "../skills/sandbox.ts";
import type { ReplayRef, TargetElement } from "../trajectory/events.ts";
import type { PageIndex, StartNavigator } from "./knowledge-adapters.ts";
import type { Observation, Planner, PlannerView, Step } from "./loop.ts";
import { replaySwipe } from "./scroll.ts";

interface ReplayOptions {
  environments?: VerifiedEnvironment[];
  source: Omit<ReplayRef, "step" | "total" | "from" | "to">;
  name: string;
  app: string | null;
  steps: readonly SkillStep[];
  params?: readonly string[];
  inner: Planner;
  pages?: PageIndex;
  navigator?: StartNavigator;
  applies?: (subgoalId: string) => boolean;
}

function locateTarget(t: TargetElement | null, o: Observation, requireElements: boolean, longPress = false): TargetElement | { reason: string } | null {
  if (!t) return null;
  // 旧的直连执行器没有元素列表时仍由设备按定位符解析。桌面观察始终有元素列表。
  if (!requireElements && !o.elements && !t.bounds) return t;
  return resolveLocator(o.elements ?? [], t, longPress);
}

/** 统一回放。每一步都返回主循环判定、派发和观察，偏离后由调用方决定接手或严格终止。 */
export class ReplayPlanner implements Planner {
  private readonly options: ReplayOptions;
  private navAttempts = 0;
  private navigating = false;
  private lastIssued: { step: SkillStep; sig: string; composer: string | null } | null = null;
  private handedOver = false;
  replayed = 0;
  deviation: { step: number; reason: string } | null = null;

  constructor(options: ReplayOptions) {
    this.options = options;
  }

  private reference(index: number): ReplayRef {
    const step = this.options.steps[index - 1];
    return { ...this.options.source, step: index, total: this.options.steps.length,
      ...(step?.from ? { from: step.from, to: step.to } : {}) };
  }

  private checkPrevious(view: PlannerView, node: string | null): string | null {
    const prev = this.lastIssued;
    if (!prev && !this.navigating) return null;
    const prefix = this.navigating ? "导航回起点页时失败" : `第 ${this.replayed} 步`;
    if (view.lastDecision?.verdict === "block") return prefix + "被守卫拦下";
    if (view.lastExecution && !view.lastExecution.ok) return prefix + "执行失败：" + (view.lastExecution.error ?? "原因未知");
    if (!prev?.step.to) return null;
    // 连贯流程由下一步核对起点，保留偏离位置；最后一步也要独立核对终点。
    if (node !== prev.step.to && this.options.steps[this.replayed]?.from !== prev.step.to) return prefix + "没有到达预期终点页面";
    const noop = prev.step.primitive === "act.clear_input" && !prev.composer?.trim();
    if (prev.step.from === prev.step.to && !noop && pageStateSig(view.observation) === prev.sig) {
      return prefix + "没有生效：页面内容没有变化";
    }
    return null;
  }

  private handover(view: PlannerView, reason?: string, index = this.replayed + 1, landingMismatch = false): Promise<Step> {
    if (reason) this.deviation = { step: index, reason };
    this.handedOver = true;
    if (this.deviation) view.recordDeviation?.(this.reference(this.deviation.step), this.deviation.reason, landingMismatch);
    const note = this.deviation
      ? `${this.options.name}执行到第 ${this.deviation.step} 步时走偏（${this.deviation.reason}），接下来由你接手`
      : `${this.options.name}执行完全部 ${this.replayed} 步。先判断任务是否已经完成：要的信息若已在屏幕上，直接 done 并在 reason 里写出；只有确实还没完成才继续操作`;
    return this.options.inner.next({ ...view, feedback: view.feedback ? view.feedback + "；" + note : note });
  }

  async next(view: PlannerView): Promise<Step> {
    const { app, inner, applies, source, pages, navigator, steps } = this.options;
    if (this.handedOver || (applies && !applies(view.subgoal.id))) return inner.next(view);
    const o = view.observation;
    if (!this.replayed && this.options.environments?.length && view.task.trigger !== "revalidation" &&
        !acceptsEnvironment(this.options.environments, view.task.appEnvironment, layoutOf(o.screen))) {
      return this.handover(view, "当前版本、语言或布局未经验证");
    }
    const node = pages?.lookup(o.package, o.fingerprint, o.sketch, o.activity)?.nodeId ?? null;
    const failed = this.checkPrevious(view, node);
    const landingMismatch = !!this.lastIssued?.step.to && !!view.lastExecution?.ok && node !== this.lastIssued.step.to;
    if (failed) return this.handover(view, failed, this.replayed, landingMismatch);
    this.lastIssued = null;
    this.navigating = false;
    const step = steps[this.replayed];
    if (view.closing || view.recovery) return this.handover(view);
    if (!step) return this.handover(view);
    if (step.from && !this.replayed && navigator && node !== step.from) {
      const nav = this.navigateToStart(o, node);
      if (nav) return nav;
      return this.handover(view);
    }
    if (app && o.package !== app) return this.handover(view, `当前前台不是技能适用的 app（${app}）`);
    if (step.from && node !== step.from) return this.handover(view, "当前页面与这一步的起点不符", this.replayed + 1, landingMismatch);
    const target = locateTarget(step.target ?? null, o, source.kind === "skill", step.args?.longPress === true);
    if (target && "reason" in target) return this.handover(view, target.reason);
    let args = { ...step.args };
    for (const [key, token] of Object.entries(args)) {
      if (!isParamToken(token)) continue;
      const values = this.options.params ?? templateOf(view.task.taskText).params;
      const value = values[paramIndexOf(token)];
      if (!value) return this.handover(view, "本次任务缺少对应输入参数");
      args[key] = value;
    }
    if (step.primitive === "act.swipe") {
      const pixels = replaySwipe(args, o);
      if (!pixels) return this.handover(view, "屏幕尺寸或滑动方向不可用，或无法唯一定位滚动容器");
      args = pixels;
    }
    this.replayed++;
    this.lastIssued = { step, sig: pageStateSig(o), composer: o.composerText };
    return { kind: "act", action: {
      primitive: step.primitive, args, channel: target ? "L1" : "L0", target, targetKey: null, inverse: null,
      intent: { content: typeof args["text"] === "string" ? args["text"] : (target?.text ?? target?.content_desc ?? ""),
        target: "", location: o.package + "/" + (o.activity ?? "") },
      ...(source.kind === "skill" ? { via_skill: { skill_id: source.id, version: source.version } } : {}),
      replay: this.reference(this.replayed),
    } };
  }

  private navigateToStart(o: Observation, node: string | null): Step | null {
    const start = this.options.steps[0]!.from!;
    if (this.navAttempts >= MAX_START_NAVIGATION) {
      this.deviation = { step: 0, reason: `导航 ${MAX_START_NAVIGATION} 次仍未回到起点页（${start}）` };
      return null;
    }
    // 不在这个 app 里（例如刚按完 home 在桌面）：先把它启动起来，页面图只覆盖 app 内的页面
    if (this.options.app && o.package !== this.options.app) {
      this.navAttempts++;
      this.navigating = true;
      return {
        kind: "act",
        action: {
          primitive: "act.launch",
          channel: "L0",
          args: { package: this.options.app, clear_task: true },
          target: null,
          targetKey: null,
          inverse: null,
        },
      };
    }
    if (node === null && this.navAttempts > 0) {
      this.deviation = { step: 0, reason: "当前页面认不出来，导航无法继续" };
      return null;
    }
    const home = this.options.navigator!.homeNodeId(o.package);
    if (!node || (home !== null && node !== home)) {
      this.navAttempts++;
      this.navigating = true;
      return {
        kind: "act",
        action: { primitive: "act.home", channel: "L0", args: {}, target: null, targetKey: null, inverse: null },
      };
    }
    const route = this.options.navigator!.route(o.package, node, start);
    if (!route || route.length === 0) {
      this.deviation = { step: 0, reason: `页面图里找不到从 ${node} 到起点页 ${start} 的路径` };
      return null;
    }
    this.navAttempts++;
    this.navigating = true;
    const first = route[0]!;
    if (first.primitive === "act.swipe") {
      const args = replaySwipe(first.args, o);
      if (!args) {
        this.deviation = { step: 0, reason: "起点导航的滚动区域已变化" };
        return null;
      }
      return { kind: "act", action: { ...first, args } };
    }
    const target = locateTarget(first.target, o, false);
    if (target && "reason" in target) {
      this.deviation = { step: 0, reason: target.reason };
      return null;
    }
    return { kind: "act", action: { ...first, target } };
  }
}

/** 回到起点页最多走几步：首页 + 路径上的几步；再多就不如交给模型。 */
const MAX_START_NAVIGATION = 5;

/** 页面内容签名：只比内容，不比页面身份（页内动作不改变 fingerprint）。 */
function pageStateSig(o: Observation): string {
  const items = o.list?.items.map((i) => `${i.title}|${i.texts.join(",")}`) ?? [];
  const selected = (o.elements ?? []).filter((e) => e.selected === true).map((e) => e.text || e.desc);
  return JSON.stringify([o.texts, items, selected, o.composerText, o.inputFocused, o.composerShowsHint ?? false]);
}
