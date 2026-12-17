import { instantiate, type Playbook } from "../knowledge/playbook.ts";
import type { PageIndex, StartNavigator } from "./knowledge-adapters.ts";
import type { Observation, PlannedAction, Planner, PlannerView, Step } from "./loop.ts";

/**
 * 滑动步骤只记了方向：执行时按当前屏幕的宽高换算成像素，换台机器也能用。
 * 起点和终点取屏幕的 3/4 与 1/4 处，与模型在真机上惯用的位移相当。
 */
export function swipePixels(args: Record<string, unknown>, screen: { width: number; height: number } | undefined): Record<string, unknown> | null {
  const direction = args["direction"];
  if (!screen || screen.width <= 0 || screen.height <= 0) return null;
  const { width, height } = screen;
  const cx = Math.round(width / 2);
  const cy = Math.round(height / 2);
  const near = (r: number) => Math.round(r);
  if (direction === "up") return { x1: cx, y1: near(height * 0.75), x2: cx, y2: near(height * 0.25) };
  if (direction === "down") return { x1: cx, y1: near(height * 0.25), x2: cx, y2: near(height * 0.75) };
  if (direction === "left") return { x1: near(width * 0.75), y1: cy, x2: near(width * 0.25), y2: cy };
  if (direction === "right") return { x1: near(width * 0.25), y1: cy, x2: near(width * 0.75), y2: cy };
  return null;
}

/**
 * 按 playbook 执行（执行模式，方案第 6 节）：每一步先确认当前页面正是该步的起点，是就直接执行，不调用模型；
 * 页面不符、上一步执行失败或被守卫拦下，就算走偏，此后交给内层规划方（模型）接手。
 * 步骤走完后也交给内层规划方，由它看画面完成剩下的事（例如读出结果并声明完成）。
 * 动作照常经原语网关与守卫，playbook 不能绕过任何审查。
 */
export class PlaybookPlanner implements Planner {
  private readonly pb: Playbook;
  private readonly params: readonly string[];
  private readonly inner: Planner;
  private readonly pages: PageIndex;
  private readonly applies: (subgoalId: string) => boolean;
  /** 起点导航：把页面带回流程的起点页；没有就不做（行为与以前一致）。 */
  private readonly navigator: StartNavigator | undefined;
  /** 已经为回到起点页走了几步；用尽就交给内层。 */
  private navAttempts = 0;
  /** 刚发出的流程步骤与发出前的页面状态：页内步骤要用它核对「到底有没有生效」。 */
  private lastIssued: { step: number; sig: string; primitive: string; composerBefore: string | null } | null = null;
  private cursor = 0;
  /** 走偏的位置与原因；没走偏为 null。 */
  deviation: { step: number; reason: string } | null = null;
  /** 不调用模型直接执行的步数。 */
  replayed = 0;
  private handedOver = false;
  /** 上一个动作是不是照 playbook 发出的。 */
  private lastWasOurs = false;

  constructor(opts: {
    playbook: Playbook;
    params: readonly string[];
    inner: Planner;
    pages: PageIndex;
    applies?: (subgoalId: string) => boolean;
    navigator?: StartNavigator;
  }) {
    this.pb = opts.playbook;
    this.params = opts.params;
    this.inner = opts.inner;
    this.pages = opts.pages;
    this.applies = opts.applies ?? (() => true);
    this.navigator = opts.navigator;
  }

  async next(view: PlannerView): Promise<Step> {
    if (!this.applies(view.subgoal.id)) return this.inner.next(view);
    // 上一步是照 playbook 做的、却执行失败或被拦下：算在那一步上走偏（包括最后一步，真机发现）
    if (!this.deviation && this.lastWasOurs) {
      const failed = view.lastExecution && !view.lastExecution.ok ? `第 ${this.cursor} 步执行失败：${view.lastExecution.error ?? "原因未知"}` : view.lastDecision?.verdict === "block" ? `第 ${this.cursor} 步被守卫拦下` : null;
      if (failed) {
        this.deviation =
          this.cursor > 0 ? { step: this.cursor, reason: failed } : { step: 0, reason: `导航回起点页时失败：${failed}` };
      }
    }
    // 页内步骤（from 与 to 是同一个页面）事后校验：动作说成功、但页面内容一点没变，就是没生效。
    // 页面指纹在页内动作时本来就不变，所以比的是内容（文字、列表、选中态、输入框），不是页面身份。
    if (!this.deviation && this.lastWasOurs && this.lastIssued && this.lastIssued.step === this.cursor && this.cursor > 0) {
      const prev = this.pb.steps[this.cursor - 1]!;
      const issued = this.lastIssued;
      // 清空一个本来就空的输入框，什么都不会变——这是对的，不算没生效（真机：搜索框本来就是空的）
      const harmlessNoop =
        issued.primitive === "act.clear_input" && (issued.composerBefore === null || issued.composerBefore.trim() === "");
      if (prev.from === prev.to && !harmlessNoop && pageStateSig(view.observation) === issued.sig) {
        this.deviation = { step: this.cursor, reason: `第 ${this.cursor} 步没有生效：页面内容没有变化` };
      }
    }
    this.lastIssued = null;

    const o = view.observation;
    const node = this.pages.lookup(o.package, o.fingerprint, o.sketch, o.activity)?.nodeId ?? null;

    // 起点导航：还没走出第一步、当前页又不是起点，先按页面图把页面带回起点页
    if (!this.deviation && this.cursor === 0 && this.navigator && this.pb.steps.length > 0 && node !== this.pb.steps[0]!.from) {
      const nav = this.navigateToStart(o, node);
      if (nav) return nav;
    }

    this.lastWasOurs = false;
    if (!this.deviation && this.cursor < this.pb.steps.length) {
      const step = this.pb.steps[this.cursor]!;
      const problem = node !== step.from ? `当前页面（${node ?? "未知页面"}）不是这一步的起点（${step.from}）` : null;
      if (!problem) {
        const a = instantiate(step.action, this.params);
        const args = a.primitive === "act.swipe" ? swipePixels(a.args, o.screen) : a.args;
        if (!args) {
          this.deviation = { step: this.cursor + 1, reason: "这一屏拿不到屏幕尺寸，滑动没法照经验做" };
        } else {
          this.cursor++;
          this.replayed++;
          this.lastWasOurs = true;
          this.lastIssued = { step: this.cursor, sig: pageStateSig(o), primitive: a.primitive, composerBefore: o.composerText };
          const action: PlannedAction = {
            primitive: a.primitive,
            channel: a.target ? "L1" : "L0",
            args,
            target: a.target,
            targetKey: null,
            inverse: null,
            intent: { content: typeof a.args["text"] === "string" ? a.args["text"] : (a.target?.text ?? a.target?.content_desc ?? ""), target: "", location: `${o.package}/${o.activity ?? ""}` },
          };
          return { kind: "act", action };
        }
      }
      if (!this.deviation) this.deviation = { step: this.cursor + 1, reason: problem ?? "这一屏和流程里记的不一样" };
    }
    // 交给内层规划方：第一次交接时说明经验步骤走到了哪里
    let note: string | null = null;
    if (!this.handedOver) {
      this.handedOver = true;
      note = this.deviation
        ? `已按以往经验执行到第 ${this.deviation.step} 步时走偏（${this.deviation.reason}），接下来由你接手`
        : `已按以往经验执行完全部 ${this.cursor} 步。先判断任务是否已经完成：要的信息若已在屏幕上，直接 done 并在 reason 里写出；只有确实还没完成才继续操作`;
    }
    return this.inner.next(note ? { ...view, feedback: view.feedback ? `${note}；${view.feedback}` : note } : view);
  }

  /**
   * 把页面带回流程的起点页：先回首页（按 home 键，任何页面都安全），再沿页面图走最短路径。
   * 走不过去或次数用尽就记走偏，交给内层——不猜坐标，也不无限按 home。
   */
  private navigateToStart(o: Observation, node: string | null): Step | null {
    const start = this.pb.steps[0]!.from;
    if (this.navAttempts >= MAX_START_NAVIGATION) {
      this.deviation = { step: 0, reason: `导航 ${MAX_START_NAVIGATION} 次仍未回到起点页（${start}）` };
      return null;
    }
    // 不在这个 app 里（例如刚按完 home 在桌面）：先把它启动起来，页面图只覆盖 app 内的页面
    if (o.package !== this.pb.app) {
      this.navAttempts++;
      this.lastWasOurs = true;
      return {
        kind: "act",
        action: {
          primitive: "act.launch",
          channel: "L0",
          args: { package: this.pb.app, clear_task: true },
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
    const home = this.navigator!.homeNodeId(o.package);
    if (!node || (home !== null && node !== home)) {
      this.navAttempts++;
      this.lastWasOurs = true;
      return {
        kind: "act",
        action: { primitive: "act.home", channel: "L0", args: {}, target: null, targetKey: null, inverse: null },
      };
    }
    const route = this.navigator!.route(o.package, node, start);
    if (!route || route.length === 0) {
      this.deviation = { step: 0, reason: `页面图里找不到从 ${node} 到起点页 ${start} 的路径` };
      return null;
    }
    this.navAttempts++;
    this.lastWasOurs = true;
    return { kind: "act", action: route[0]! };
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
