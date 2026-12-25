import { resolveLocator } from "./locator.ts";
import type { DemoStep, PlannedAction, Planner, PlannerView, Step } from "./loop.ts";

/**
 * 示范复跑（19.3：人工示范得来的知识须靠自己复跑成功才算数）：按人示范时的步骤自己做一遍。
 * 点击按控件文字（没有文字时按描述）重新定位，输入照原文；动作照常经原语网关与守卫。
 * 某一步执行失败或被拦下就交给内层规划方（模型）接手；步骤做完后也交给它完成剩下的事。
 * 这次运行有完整的页面观察，裁判通过后由进化按正常流程抽象，知识来源标为人工示范。
 */
export class DemoReplayPlanner implements Planner {
  private readonly steps: readonly DemoStep[];
  private readonly inner: Planner;
  private readonly applies: (subgoalId: string) => boolean;
  private cursor = 0;
  private lastWasOurs = false;
  private handedOver = false;
  deviation: { step: number; reason: string } | null = null;
  replayed = 0;

  constructor(opts: { steps: readonly DemoStep[]; inner: Planner; applies?: (subgoalId: string) => boolean }) {
    this.steps = opts.steps;
    this.inner = opts.inner;
    this.applies = opts.applies ?? (() => true);
  }

  async next(view: PlannerView): Promise<Step> {
    if (!this.applies(view.subgoal.id)) return this.inner.next(view);
    if (!this.deviation && this.lastWasOurs) {
      const failed = view.lastExecution && !view.lastExecution.ok ? `第 ${this.cursor} 步执行失败：${view.lastExecution.error ?? "原因未知"}` : view.lastDecision?.verdict === "block" ? `第 ${this.cursor} 步被守卫拦下` : null;
      if (failed) this.deviation = { step: this.cursor, reason: failed };
    }
    this.lastWasOurs = false;
    if (!this.deviation && this.cursor < this.steps.length) {
      const st = this.steps[this.cursor]!;
      const o = view.observation;
      const locator = st.text ? { text: st.text } : { content_desc: st.desc };
      const target = st.kind === "tap" && o.elements ? resolveLocator(o.elements, locator) : locator;
      if ("reason" in target) {
        this.deviation = { step: this.cursor + 1, reason: target.reason };
        return this.handover(view);
      }
      this.cursor++;
      this.replayed++;
      this.lastWasOurs = true;
      const location = `${o.package}/${o.activity ?? ""}`;
      const action: PlannedAction =
        st.kind === "input"
          ? { primitive: "act.input", channel: "L0", args: { text: st.text }, target: null, targetKey: null, inverse: null, intent: { content: st.text, target: "", location } }
          : {
              primitive: "act.tap",
              channel: "L1",
              args: {},
              target,
              targetKey: null,
              inverse: null,
              intent: { content: st.text || st.desc, target: "", location },
            };
      return { kind: "act", action };
    }
    return this.handover(view);
  }

  private handover(view: PlannerView): Promise<Step> {
    let note: string | null = null;
    if (!this.handedOver) {
      this.handedOver = true;
      note = this.deviation
        ? `已按人工示范的步骤做到第 ${this.deviation.step} 步时走偏（${this.deviation.reason}），接下来由你接手`
        : `已按人工示范的步骤做完全部 ${this.cursor} 步，请看当前画面完成剩下的事`;
    }
    return this.inner.next(note ? { ...view, feedback: view.feedback ? `${note}；${view.feedback}` : note } : view);
  }
}
