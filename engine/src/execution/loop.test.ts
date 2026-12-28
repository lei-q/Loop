import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { PrimitiveManifest, RuleBook, type Approval } from "../governance/aggregates.ts";
import { PrimitiveGateway, type Executor } from "../governance/gateway.ts";
import { GuardService } from "../governance/guard.ts";
import type { LeakNotification } from "../governance/leak.ts";
import { TrajectoryPendingActions } from "../governance/pending-action.ts";
import type { Scope, TargetElement } from "../trajectory/events.ts";
import { readRun, TrajectoryWriter } from "../trajectory/writer.ts";
import { runTask, screenSignature, submittedContent, titleBand, type LoopDeps, type Observation, type Observer, type Planner, type PlannerView, type ScreenElement, type Step, type TaskSpec } from "./loop.ts";
import { Run } from "./run.ts";
import { Perception } from "../device/perception.ts";
import { feedbackSnapshots } from "../evolution/cycle.ts";
import { summarizeRun } from "../evolution/telemetry.ts";
import { buildCloudPackageFromTelemetry, newInstallation } from "../feedback/cloud-contract.ts";

const ACC: Scope = { kind: "account", account_id: "acc-1" };
const USER: Approval = { by: "user", at: "2026-12-08T10:00:00.000Z" };
const MSG = "周末一起去露营吗？";

// ---------------------------------------------------------------------------
// 假设备：一个只有店铺页和聊天页的小红书
// ---------------------------------------------------------------------------

class FakePhone implements Observer, Executor {
  /** 执行器被调用的次数（只应来自原语网关）。 */
  executions = 0;
  page: "shop" | "chat" = "shop";
  cart: string[] = [];
  composer = "";
  sent: string[] = [];
  toast: string | null = null;
  /** 模拟 app 截断输入内容。 */
  truncateInputTo: number | null = null;
  /** 每次执行收到的 actionId（契约 §2.2：重试要复用同一个 id）。 */
  actionIds: string[] = [];
  /** 下一次执行返回宿主底线拒绝（契约 §2.2）。 */
  blockNext: { reason: "commit_denied" | "takeover" | "human_only" | "tainted"; word?: string } | null = null;
  /** 读屏失败、只有截图（契约 §2.1 的 screenOnly）。 */
  screenOnly = false;
  /** 盖在页面上的系统弹窗；点它的坐标就消失。 */
  popup: NonNullable<Observation["popup"]> | null = null;
  /** 盖在页面上的广告 / 更新提示；点它的坐标就消失。 */
  popupDismiss: NonNullable<Observation["popupDismiss"]> | null = null;
  /** 收到过的坐标点击（关弹窗用）。 */
  taps: Array<[number, number]> = [];

  async observe(): Promise<Observation> {
    const texts = this.page === "shop" ? ["店铺", ...this.cart.map((i) => `购物车:${i}`)] : ["聊天", ...this.sent.map((m) => `消息:${m}`)];
    if (this.toast) texts.push(this.toast);
    return {
      package: "com.xingin.xhs",
      activity: this.page === "shop" ? "ShopActivity" : "ChatActivity",
      fingerprint: this.page,
      texts,
      inputFocused: this.page === "chat",
      composerText: this.page === "chat" ? this.composer : null,
      pageKind: this.page === "chat" ? "chat" : null,
      ...(this.screenOnly ? { screenOnly: true, raw: { treeXml: null, png: new Uint8Array([1, 2, 3]) } } : {}),
      ...(this.popup ? { popup: this.popup } : {}),
      ...(this.popupDismiss ? { popupDismiss: this.popupDismiss } : {}),
    };
  }

  async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null, actionId?: string) {
    this.executions++;
    this.actionIds.push(actionId ?? "");
    if (this.blockNext) {
      const b = this.blockNext;
      this.blockNext = null;
      return { ok: false, error: "宿主拒绝", blocked: b };
    }
    this.toast = null;
    const text = target?.text ?? "";
    // 关弹窗是纯坐标点击：没有目标控件，命中哪个框就让哪个框消失。
    if (primitive === "act.tap" && target === null && typeof args["x"] === "number") {
      const p: [number, number] = [Number(args["x"]), Number(args["y"])];
      this.taps.push(p);
      const hit = (h: NonNullable<Observation["popup"]>) => h.x === p[0] && h.y === p[1];
      if (this.popup && hit(this.popup)) this.popup = null;
      if (this.popupDismiss && hit(this.popupDismiss)) this.popupDismiss = null;
      return { ok: true, error: null };
    }
    if (primitive === "act.launch") this.page = args["page"] as "shop" | "chat";
    else if (primitive === "act.clear_input") this.composer = "";
    else if (primitive === "act.input") {
      const t = String(args["text"]);
      this.composer = this.truncateInputTo === null ? t : t.slice(0, this.truncateInputTo);
    } else if (primitive === "act.tap" && text === "加入购物车") this.cart.push(String(args["item"]));
    else if (primitive === "act.tap" && text === "移出购物车") this.cart = this.cart.filter((i) => i !== args["item"]);
    else if (primitive === "act.tap" && (text === "发送" || (target?.resource_id ?? "").endsWith("btn_send_icon"))) {
      this.sent.push(this.composer);
      this.composer = "";
      this.toast = "发送成功";
    } else return { ok: false, error: `未知动作 ${primitive} ${text}` };
    return { ok: true, error: null };
  }
}

// ---------------------------------------------------------------------------
// 假规划：按子目标写死的脚本
// ---------------------------------------------------------------------------

const tap = (text: string, extra: Partial<TargetElement> = {}): TargetElement => ({ text, ...extra });

function scriptedPlanner(phone: FakePhone, opts: { sendIcon?: boolean } = {}): Planner {
  return {
    async next(v: PlannerView): Promise<Step> {
      const sg = v.subgoal.id;
      if (sg === "add-item") {
        const item = v.attempt === 1 ? "错的奶茶" : "正确奶茶";
        if (phone.cart.includes(item)) return { kind: "subgoal_failed", reason: "加错了商品" };
        return {
          kind: "act",
          action: { primitive: "act.tap", channel: "L1", args: { item }, target: tap("加入购物车"), targetKey: null, inverse: { primitive: "act.tap", args: { item }, target: tap("移出购物车") } },
        };
      }
      if (sg === "reply" || sg === "submit") {
        if (phone.page !== "chat") return { kind: "act", action: { primitive: "act.launch", channel: "L0", args: { page: "chat" }, target: null, targetKey: null, inverse: null } };
        if (phone.composer === "") return { kind: "act", action: { primitive: "act.input", channel: "L0", args: { text: MSG }, target: null, targetKey: null, inverse: null } };
        const target = opts.sendIcon ? { resource_id: "com.xingin.xhs:id/btn_send_icon" } : tap("发送");
        return {
          kind: "act",
          action: {
            primitive: "act.tap",
            channel: "L1",
            args: {},
            target,
            targetKey: "dm:friend-1",
            inverse: null,
            intent: { content: MSG, target: "dm:friend-1", location: "com.xingin.xhs/聊天页" },
            commit: sg === "submit",
          },
        };
      }
      return { kind: "give_up", reason: `不认识的子目标 ${sg}` };
    },
  };
}


// ---------------------------------------------------------------------------

let root: string;
let clock: number;
let seq: number;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "loop-"));
  clock = Date.UTC(2026, 11, 8, 10, 0, 0);
  seq = 0;
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function deps(phone: FakePhone, planner: Planner, notices: LeakNotification[] = [], rulebook = new RuleBook()): LoopDeps {
  const writer = new TrajectoryWriter({ root, now: () => clock++, fsync: false });
  return {
    writer,
    gateway: new PrimitiveGateway(new GuardService({ rulebook, manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 100 }), phone),
    rulebook,
    pending: TrajectoryPendingActions.load(root, writer),
    observer: phone,
    planner,
    notifier: {
      async leak(n) {
        notices.push(n);
        return true;
      },
    },
    now: () => clock,
    newId: () => `pa-${++seq}`,
    autonomy: null,
    socialQuotaRemaining: 5,
    sleep: async (ms) => { clock += ms; },
  };
}

test("微信模拟执行只从已核对的搜索页生成入口，旧轨迹与语音聊天仅计汇总", async () => {
  const app = "com.tencent.mm";
  const env = { version: "8.0.80", locale: "zh-CN" };
  const view = (activity: string, body: string) => new Perception().observe({
    pkg: app, activity, png: null, screen: null,
    treeXml: '<hierarchy><node package="com.tencent.mm" bounds="[0,0][720,1280]">' + body + '</node></hierarchy>',
  });
  const entry = '<node package="com.tencent.mm" text="搜索" clickable="true" bounds="[550,20][700,110]"/>';
  const search = view(".FTSMainUI",
    '<node package="com.tencent.mm" class="android.widget.EditText" focused="true" bounds="[20,20][480,100]"/>' +
    '<node package="com.tencent.mm" text="取消" bounds="[500,20][700,100]"/>' +
    '<node package="com.tencent.mm" text="联系人" bounds="[0,160][320,230]"/>');
  const run = async (runId: string, voice: boolean) => {
    const phone = new FakePhone();
    const start = view(".LauncherUI", entry + (voice ? '<node package="com.tencent.mm" text="按住说话" bounds="[70,900][470,1010]"/>' : ""));
    phone.observe = async () => phone.executions ? search : start;
    phone.execute = async () => { phone.executions++; return { ok: true, error: null }; };
    const context = deps(phone, { async next() {
      if (phone.executions) return { kind: "claim_done", evidence: "搜索页已就绪" };
      return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: tap("搜索"), targetKey: null, inverse: null } };
    } });
    context.verifyCompletion = async () => ({ pass: true, reason: "模拟核验" });
    const result = await runTask(context, { ...replyTask(runId), targetApp: app, taskText: "搜索「测试」", origin: "chat",
      appEnvironment: env, loopVersion: "0.2.42", subgoals: [
        { id: "find", description: "打开搜索页", acceptanceRules: [], accept: () => false, plannerMayAccept: true },
      ] });
    assert.equal(result.outcome, "success");
    assert.equal(phone.executions, 1);
    return readRun(root, ACC, runId).events;
  };
  const valid = await run("wx-search", false);
  const voice = await run("wx-voice", true);
  const legacy = await run("wx-legacy", false);
  legacy.find(e => e.type === "RunStarted")!.payload.knowledge_version = "kv-1";
  const rows = [valid, voice, legacy].map(events => ({
    events, summary: summarizeRun({ runId: events[0]!.run_id!, events })!,
  }));
  const { telemetry } = feedbackSnapshots(rows, app, true, clock)[0]!;
  assert.equal(telemetry.stats.success, 3);
  assert.equal(telemetry.cases.length, 1);
  assert.deepEqual(telemetry.navigation?.counts.map(row => row.count), [1]);
  const installation = newInstallation();
  const pkg = buildCloudPackageFromTelemetry({
    telemetry, scope: "app", app: { packageName: app, version: env.version }, installationSecret: installation.secret,
    consent: { mode: "samples", policyVersion: "2026-12-16" },
    installation: { anonymousId: installation.anonymousId, clientVersion: "0.2.42", engineVersion: "0.2.42", platform: "darwin" },
  });
  assert.equal(pkg.cases?.[0]?.navigation?.operation, "open_search");
  assert.equal(pkg.cases?.[0]?.knowledgeVersion, "kv-2");
  assert.doesNotMatch(JSON.stringify(pkg), /按住说话|联系人|LauncherUI|com.tencent.mm|测试/);
});

test("微信旧页面图标成搜索页时，当前会话输入框的回车仍需经过提交检查", async () => {
  const phone = new FakePhone();
  phone.observe = async () => ({ package: "com.tencent.mm", activity: ".LauncherUI", fingerprint: "old-search",
    texts: ["搜索", "联系人"], inputFocused: true, composerText: "测试", pageKind: null });
  const env = deps(phone, { async next(view) {
    assert.equal(view.observation.pageKind, null);
    return { kind: "act", action: { primitive: "act.key", channel: "L0", args: { key: "ENTER" }, target: null,
      targetKey: null, inverse: null, intent: { content: "测试", target: "", location: "微信" } } };
  } });
  env.pages = { lookup: () => ({ nodeId: "n", name: "旧搜索页", kind: "search", matchedBy: "exact" }) };
  const result = await runTask(env, { ...replyTask("wechat-enter"), targetApp: "com.tencent.mm", taskText: "查找联系人",
    subgoals: [{ id: "task", description: "查找联系人", accept: () => false, acceptanceRules: [] }] });
  assert.equal(result.outcome, "partial");
  assert.equal(phone.executions, 0);
});

test("小红书全局搜索不误用个人页的同名搜索，明确搜索个人笔记时保留入口", async () => {
  for (const local of [false,true]) {
    const phone = new FakePhone();
    const read = phone.observe.bind(phone);
    const element = (desc:string, top:number) => ({desc, text:"",clickable:true,focused:false,editable:false,
      selected:desc === "我",bounds:[0,top,100,top+60] as [number,number,number,number]});
    phone.observe = async () => ({...await read(), activity:".IndexActivityV2",screen:{width:1080,height:2000},
      elements:[element("我",1900),element("首页",1900),element("搜索",160)]});
    const goal = local ? "在我的笔记中搜索「露营」" : "在小红书搜索「露营」";
    let decisions = 0;
    const planner: Planner = {async next(v) {
      if (decisions++) return {kind:"give_up",reason:v.feedback ?? "没有反馈"};
      return {kind:"act",action:{primitive:"act.tap",channel:"L1",args:{},target:{content_desc:"搜索",bounds:[0,160,100,220]},targetKey:null,inverse:null}};
    }};
    const result = await runTask(deps(phone,planner),{...replyTask("profile-search-"+local),taskText:goal,
      subgoals:[{id:"task",description:goal,accept:()=>false,acceptanceRules:[]}]});
    assert.equal(phone.executions,local ? 1 : 0);
    if (!local) assert.match(result.reason,/首页/);
  }
});

test("小红书笔记中心被固定分类栏遮挡时不点，重新定位露出的卡片", async () => {
  const phone = new FakePhone();
  const read = phone.observe.bind(phone);
  phone.observe = async () => ({ ...await read(), activity: ".GlobalSearchActivity", screen: { width: 1440, height: 2560 },
    rankedScreen: { kind: "笔记", rows: [{ title: "露营装备", author: "", likes: "" }] },
    elements: [{ text: "", desc: "", clickable: false, editable: false, focused: false, scrollable: true, bounds: [12, 228, 1144, 360] }] });
  const attempted: number[] = [];
  phone.execute = async (_, __, target) => {
    attempted.push(target!.bounds![1]);
    return { ok: true, error: null };
  };
  let calls = 0;
  const planner: Planner = { async next(view) {
    if (attempted.length) return { kind: "give_up", reason: "核对结束" };
    if (calls++) assert.match(view.feedback ?? "", /遮住/);
    return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, targetKey: null, inverse: null,
      target: { bounds: calls === 1 ? [15, 72, 713, 434] : [15, 449, 713, 1266] } } };
  } };
  const goal = "读取前两篇笔记的标题、作者和点赞数";
  await runTask(deps(phone, planner), { ...replyTask("covered-card"), taskText: goal,
    subgoals: [{ id: "task", description: goal, acceptanceRules: [], accept: () => false, plannerMayAccept: true }] });
  assert.deepEqual(attempted, [449]);
});

test("小红书搜索入口等待聚焦后结束，公共技能与普通点击读取相同帧数", async () => {
  for (const via of [false, true]) {
    const phone = new FakePhone();
    const observe = phone.observe.bind(phone);
    let reads = 0;
    phone.observe = async () => {
      reads++;
      return { ...await observe(), activity: reads === 1 ? ".IndexActivityV2" : ".GlobalSearchActivity",
        inputFocused: reads >= 3, fingerprint: "page-" + reads, texts: ["搜索"] };
    };
    phone.execute = async () => { phone.executions++; return { ok: true, error: null }; };
    const planner: Planner = { async next() {
      return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: { content_desc: "搜索" },
        targetKey: null, inverse: null, via_skill: via ? { skill_id: "search", version: "1" } : null } };
    } };
    const result = await runTask(deps(phone, planner), { ...replyTask("settle-search-" + via), taskText: "打开搜索页",
      subgoals: [{ id: "task", description: "打开搜索页", accept: o => o.inputFocused, acceptanceRules: [] }] });
    assert.equal(result.outcome, "success");
    assert.equal(reads, 3);
    assert.equal(phone.executions, 1);
  }
});

test("限时刷推荐按有效前台画面计时，排除启动、离开与重试间隔，提前总结要继续", async () => {
  const phone = new FakePhone();
  const targetApp = "com.ss.android.ugc.aweme";
  const goal = "在抖音刷两分钟推荐视频，正常上下滑，不要点赞，最后总结";
  let count = 0;
  phone.observe = async () => {
    count++;
    clock += count === 1 ? 140_000 : 60_000;
    const feed = count !== 1 && count !== 4;
    return {
      package: feed ? targetApp : "launcher", activity: feed ? ".SplashActivity" : ".Home", fingerprint: String(count),
      texts: feed ? ["首页", "推荐", "消息", "我", "视频" + count] : ["推荐"],
      inputFocused: false, composerText: null, pageKind: null,
    };
  };
  phone.execute = async () => { phone.executions++; return { ok: true, error: null }; };
  const spans: number[] = [];
  const planner: Planner = { async next(view) {
    spans.push(view.browse?.elapsedMs ?? -1);
    if (count === 3 || count === 5 || count === 6) return { kind: "claim_done", evidence: "观察到宠物视频" };
    if (count === 4) return { kind: "subgoal_failed", reason: "需要重新进入" };
    return { kind: "act", action: { primitive: "act.swipe", channel: "L0", args: { x1: 100, y1: 600, x2: 100, y2: 250 }, target: null, targetKey: null, inverse: null } };
  } };
  const task = { ...replyTask("browse-duration"), targetApp, taskText: goal,
    subgoals: [{ id: "task", description: goal, acceptanceRules: [], accept: () => false, plannerMayAccept: true }] };
  const result = await runTask(deps(phone, planner), task);
  assert.equal(result.outcome, "success");
  assert.deepEqual(spans.map(ms => Math.floor(ms / 1000)), [0, 0, 60, 60, 60, 120]);
  assert.equal(phone.executions, 2);
});

test("单次上滑：旧树只补读，不重复派发，也不允许零次就报完成", async () => {
  const phone = new FakePhone();
  let readsAfterSwipe = 0;
  const observe = phone.observe.bind(phone);
  phone.observe = async () => ({ ...await observe(), texts: phone.executions && ++readsAfterSwipe >= 2 ? ["壁纸"] : ["网络"] });
  phone.execute = async () => { phone.executions++; return { ok: true, error: null }; };
  let calls = 0;
  const planner: Planner = { async next(v) {
    calls++;
    if (calls === 1) return { kind: "claim_done", evidence: "还没滑" };
    if (calls <= 3) return { kind: "act", action: { primitive: "act.swipe", channel: "L0", args: { x1: 20, y1: 500, x2: 20, y2: 100 }, target: null, targetKey: null, inverse: null } };
    assert.match(v.feedback ?? "", /滑动/);
    return { kind: "claim_done", evidence: v.observation.texts.join("、") };
  } };
  const goal = "在当前软件向上滑动一次，看看下方还有什么设置项，不要点任何东西，不要切换应用。";
  const result = await runTask(deps(phone, planner), { ...replyTask("single-swipe"), taskText: goal, executeTask: true,
    subgoals: [{ id: "task", description: goal, accept: () => false, acceptanceRules: [], plannerMayAccept: true }] });
  assert.equal(phone.executions, 1);
  assert.equal(result.claims[0]?.evidence, "壁纸");
  const executed = readRun(root, ACC, "single-swipe").events.find(e => e.type === "ActionExecuted");
  assert.ok(executed?.type === "ActionExecuted" && executed.payload.screen_changed);
});

test("单次手势的成功计数跨重试保留，从轨迹重建后仍为一次", async () => {
  const phone = new FakePhone();
  phone.execute = async () => { phone.executions++; return { ok: true, error: null }; };
  const goal = "上滑一次，读取屏幕";
  let calls = 0;
  const planner: Planner = { async next() {
    calls++;
    if (calls === 2) return { kind: "subgoal_failed", reason: "模型暂时不可用" };
    if (calls === 4) return { kind: "claim_done", evidence: "列表已到底" };
    return { kind: "act", action: { primitive: "act.swipe", channel: "L0", args: { direction: "up" }, target: null, targetKey: null, inverse: null } };
  } };
  const result = await runTask(deps(phone, planner), { ...replyTask("retry-swipe"), taskText: goal, executeTask: true,
    subgoals: [{ id: "task", description: goal, accept: () => false, acceptanceRules: [], plannerMayAccept: true }] });
  assert.equal(result.outcome, "success");
  assert.equal(phone.executions, 1);
  assert.equal(Run.fromEvents(readRun(root, ACC, "retry-swipe").events).swipeCount("task"), 1);
});

const has = (needle: string) => (o: Observation) => o.texts.includes(needle);

function replyTask(runId: string, mode: "learning" | "execution" = "learning"): TaskSpec {
  return {
    runId,
    scope: ACC,
    deviceId: "dev-1",
    trigger: "user",
    mode,
    taskText: "点一杯正确的奶茶，然后回复朋友",
    subgoals: [
      { id: "add-item", description: "把正确奶茶加入购物车", acceptanceRules: ["购物车含正确奶茶"], accept: has("购物车:正确奶茶") },
      { id: "reply", description: "回复朋友", acceptanceRules: ["消息已发出"], accept: has(`消息:${MSG}`) },
    ],
  };
}

test("对话连续发送两条回复，提交后回到原任务核验", async () => {
  const phone = new FakePhone();
  phone.page = "chat";
  const replies = ["才没有呢，你太久没来啦～", "不讲不讲，你再听几遍看看"];
  const planner: Planner = { async next() {
    const text = replies[phone.sent.length];
    if (!text) return { kind: "claim_done", evidence: "列表已显示两条回复" };
    if (!phone.composer) return { kind: "act", action: { primitive: "act.input", channel: "L0", args: { text }, target: null, targetKey: null, inverse: null } };
    return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: tap("发送"), targetKey: null, inverse: null,
      intent: { content: text, target: "评论", location: "聊天页" } } };
  } };
  const d = deps(phone, planner);
  d.verifyCompletion = async () => ({pass: phone.sent.length === 2, reason: "核对列表"});
  const result = await runTask(d, { ...replyTask("chat-replies"), executeTask: true, taskText: "回复两条评论",
    subgoals: [{id:"reply", description:"回复两条", acceptanceRules:["列表显示两条"], accept: () => false, plannerMayAccept:true}] });
  assert.deepEqual(phone.sent, replies, result.reason);
  assert.equal(result.pendingActionId, null);
  assert.equal(result.outcome, "success");
  assert.equal(result.claims[0]?.evidence, "列表已显示两条回复");
  assertReplayable("chat-replies");
});

test("重新读屏发现内容变化时跳过过期点击", async () => {
  const phone = new FakePhone();
  phone.page = "chat";
  phone.composer = MSG;
  const read = phone.observe.bind(phone);
  let reads = 0;
  phone.observe = async () => {
    if (++reads === 2) phone.composer = "其他内容";
    return read();
  };
  const d = deps(phone, scriptedPlanner(phone));
  await runTask(d, {...replyTask("change"), executeTask:true, subgoals:[replyTask("x").subgoals[1]!]});
  assert.deepEqual(phone.sent, []);
});

function submitTask(runId: string, pendingActionId: string): TaskSpec {
  return {
    runId,
    scope: ACC,
    deviceId: "dev-1",
    trigger: "submission",
    mode: "execution",
    taskText: "提交已确认的私信",
    pendingActionId,
    subgoals: [{ id: "submit", description: "发送已确认的私信", acceptanceRules: ["消息已发出"], accept: has(`消息:${MSG}`) }],
  };
}

/** 每次运行的轨迹都必须能被运行聚合完整重建。 */
function assertReplayable(runId: string): void {
  const { events, corruptLines } = readRun(root, ACC, runId);
  assert.equal(corruptLines, 0);
  assert.equal(Run.fromEvents(events).status, "finished");
}

describe("端到端：挡路的弹窗不经过规划方", () => {
  test("系统权限框：直接在按钮上点一下，规划方这一步不被调用", async () => {
    const phone = new FakePhone();
    phone.popup = { x: 540, y: 1050, button: "允许", why: "系统弹窗（com.android.permissioncontroller）" };
    let calls = 0;
    const planner: Planner = {
      async next() {
        calls++;
        return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: { item: "正确奶茶" }, target: tap("加入购物车"), targetKey: null, inverse: { primitive: "act.tap", args: { item: "正确奶茶" }, target: tap("移出购物车") } } };
      },
    };
    const task: TaskSpec = {
      ...replyTask("run-popup"),
      subgoals: [{ id: "add-item", description: "加购", acceptanceRules: ["购物车含正确奶茶"], accept: has("购物车:正确奶茶") }],
    };

    await runTask(deps(phone, planner), task);

    assert.deepEqual(phone.taps, [[540, 1050]], "弹窗按钮上应只点一次");
    assert.equal(calls, 1, "关掉弹窗之后才轮到规划方");
  });

  test("成功的一步之后不碰广告 / 更新提示", async () => {
    const phone = new FakePhone();
    phone.popupDismiss = { x: 970, y: 110, button: "跳过", why: "弹窗 / 广告" };
    let calls = 0;
    const planner: Planner = {
      async next() {
        calls++;
        if (calls === 1) return { kind: "act", action: { primitive: "act.input", channel: "L0", args: { text: "字" }, target: null, targetKey: null, inverse: null } };
        assert.equal(phone.taps.length, 0, "上一步成功了，不该顺手点广告");
        return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: { item: "正确奶茶" }, target: tap("加入购物车"), targetKey: null, inverse: { primitive: "act.tap", args: { item: "正确奶茶" }, target: tap("移出购物车") } } };
      },
    };
    const task: TaskSpec = {
      ...replyTask("run-ad-ok"),
      subgoals: [{ id: "add-item", description: "加购", acceptanceRules: ["购物车含正确奶茶"], accept: has("购物车:正确奶茶") }],
    };

    await runTask(deps(phone, planner), task);

    assert.deepEqual(phone.taps, [], "广告始终没被点");
    assert.equal(calls, 2);
  });

  test("一步没做成之后才关广告，关完再交回规划方", async () => {
    const phone = new FakePhone();
    phone.popupDismiss = { x: 970, y: 110, button: "跳过", why: "弹窗 / 广告" };
    let calls = 0;
    const planner: Planner = {
      async next() {
        calls++;
        if (calls === 1) return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: tap("购物车"), targetKey: null, inverse: null } };
        assert.deepEqual(phone.taps, [[970, 110]], "第二步之前广告应已关掉");
        return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: { item: "正确奶茶" }, target: tap("加入购物车"), targetKey: null, inverse: { primitive: "act.tap", args: { item: "正确奶茶" }, target: tap("移出购物车") } } };
      },
    };
    const task: TaskSpec = {
      ...replyTask("run-ad-fail"),
      subgoals: [{ id: "add-item", description: "加购", acceptanceRules: ["购物车含正确奶茶"], accept: has("购物车:正确奶茶") }],
    };

    await runTask(deps(phone, planner), task);

    assert.deepEqual(phone.taps, [[970, 110]]);
    assert.equal(calls, 2);
  });
});

describe("端到端：读屏失败时只有截图（screenOnly）", () => {
  test("点按、输入不执行，只放行滑动；并告诉规划方原因", async () => {
    const phone = new FakePhone();
    phone.screenOnly = true;
    const feedbacks: string[] = [];
    let calls = 0;
    const planner: Planner = {
      async next(v) {
        feedbacks.push(v.feedback ?? "");
        calls++;
        if (calls === 1) {
          return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: tap("加入购物车"), targetKey: null, inverse: null } };
        }
        if (calls === 2) {
          return { kind: "act", action: { primitive: "act.swipe", channel: "L0", args: { direction: "up" }, target: null, targetKey: null, inverse: null } };
        }
        return { kind: "give_up", reason: "只有截图，读不到信息" };
      },
    };
    const runId = "run-screen-only-1";
    const task: TaskSpec = {
      runId,
      scope: ACC,
      deviceId: "dev-1",
      trigger: "user",
      mode: "learning",
      taskText: "看截图回答",
      subgoals: [{ id: "look", description: "看截图", acceptanceRules: ["看完"], accept: () => false }],
    };
    const result = await runTask(deps(phone, planner), task);
    assert.equal(phone.executions, 1, "只有滑动被执行，点按没有下发");
    assert.equal(result.outcome, "fail");
    assert.ok(feedbacks[1]?.includes("只有截图"), `第二次规划应收到原因：${feedbacks[1]}`);
    const events = readRun(root, ACC, runId).events;
    assert.ok(events.some((e) => e.type === "Escalated" && e.payload.reason.includes("act.tap")), "轨迹里记下了拒绝原因");
  });
});

describe("端到端：前台已经是这个 app 时不再重复启动", () => {
  test("相同包名的 launch 不执行，改为提示直接操作", async () => {
    const phone = new FakePhone();
    const feedbacks: string[] = [];
    let calls = 0;
    const planner: Planner = {
      async next(v) {
        feedbacks.push(v.feedback ?? "");
        calls++;
        if (calls === 1) {
          return { kind: "act", action: { primitive: "act.launch", channel: "L0", args: { package: "com.xingin.xhs" }, target: null, targetKey: null, inverse: null } };
        }
        if (calls === 2) {
          return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: { item: "奶茶" }, target: tap("加入购物车"), targetKey: null, inverse: { primitive: "act.tap", args: { item: "奶茶" }, target: tap("移出购物车") } } };
        }
        return { kind: "give_up", reason: "结束" };
      },
    };
    const runId = "run-no-relaunch-1";
    const task: TaskSpec = {
      runId,
      scope: ACC,
      deviceId: "dev-1",
      trigger: "user",
      mode: "learning",
      taskText: "加购",
      subgoals: [{ id: "add", description: "加购", acceptanceRules: ["加购成功"], accept: has("购物车:奶茶") }],
    };
    await runTask(deps(phone, planner), task);
    assert.equal(phone.executions, 1, "launch 没有下发，只有点按执行");
    assert.ok(feedbacks[1]?.includes("前台就是"), `第二次规划应收到提示：${feedbacks[1]}`);
    const events = readRun(root, ACC, runId).events;
    assert.ok(events.some((e) => e.type === "Escalated" && e.payload.reason.includes("不重复启动")));
  });
});

describe("端到端：走错一步 → 补偿 → 转草稿 → 确认 → 核对后提交", () => {
  test("完整链路", async () => {
    const phone = new FakePhone();
    const d1 = deps(phone, scriptedPlanner(phone));

    // 第一次运行：学习模式，先加错商品，换一次做法加对；回复时被守卫转草稿
    const r1 = await runTask(d1, replyTask("run-1"));
    assert.equal(r1.outcome, "partial");
    assert.equal(r1.reason, "awaiting_confirmation");
    assert.deepEqual(phone.cart, ["正确奶茶"], "走错时加的商品应被补偿移除，加对的保留");
    assert.deepEqual(phone.sent, [], "未经确认不能发出");
    const types = readRun(root, ACC, "run-1").events.map((e) => e.type);
    assert.ok(types.includes("CompensationExecuted") && types.includes("CompensationCompleted"));
    assertReplayable("run-1");

    // 重启后：待确认动作从轨迹恢复，用户确认
    const d2 = deps(phone, scriptedPlanner(phone));
    const pa = d2.pending.get(r1.pendingActionId!)!;
    assert.equal(pa.status, "pending");
    const next = pa.confirm(USER, pa.intentHash, clock);
    assert.equal(next.kind, "submission_task");
    d2.pending.save(pa);

    // 第二次运行：提交任务，核对内容一致后发出
    phone.page = "shop";
    const r2 = await runTask(d2, submitTask("run-2", pa.id));
    assert.equal(r2.outcome, "success");
    assert.equal(r2.reason, "submitted");
    assert.deepEqual(phone.sent, [MSG]);
    assert.equal(r2.leaks, 0, "已确认的动作不算漏拦");
    assert.equal(deps(phone, scriptedPlanner(phone)).pending.get(pa.id)!.status, "submitted");
    assertReplayable("run-2");
  });

  test("提交前发现内容被 app 截断：不发出，退回待确认", async () => {
    const phone = new FakePhone();
    const d = deps(phone, scriptedPlanner(phone));
    const r1 = await runTask(d, { ...replyTask("run-3"), subgoals: [replyTask("x").subgoals[1]!] });
    const pa = d.pending.get(r1.pendingActionId!)!;
    pa.confirm(USER, pa.intentHash, clock);
    d.pending.save(pa);

    phone.truncateInputTo = 4;
    phone.composer = "";
    const r2 = await runTask(d, submitTask("run-4", pa.id));
    assert.equal(r2.outcome, "fail");
    assert.equal(r2.reason, "content_mismatch");
    assert.deepEqual(phone.sent, []);
    assert.equal(pa.status, "pending");
    assert.equal(pa.returnReason, "content_mismatch");
    assertReplayable("run-4");
  });

  test("未确认的待确认动作不能被提交任务执行", async () => {
    const phone = new FakePhone();
    const d = deps(phone, scriptedPlanner(phone));
    const r1 = await runTask(d, { ...replyTask("run-5"), subgoals: [replyTask("x").subgoals[1]!] });
    const r2 = await runTask(d, submitTask("run-6", r1.pendingActionId!));
    assert.equal(r2.outcome, "fail");
    assert.equal(r2.reason, "pending_action_not_confirmed");
    assert.deepEqual(phone.sent, []);
  });
});

describe("端到端：漏拦 → 通知 → 习得规则 → 下次转草稿", () => {
  test("无文字发送图标第一次被放行并发出，之后被拦下", async () => {
    const phone = new FakePhone();
    const notices: LeakNotification[] = [];
    const rulebook = new RuleBook();
    const d = deps(phone, scriptedPlanner(phone, { sendIcon: true }), notices, rulebook);
    const task: TaskSpec = { ...replyTask("run-7", "execution"), subgoals: [replyTask("x").subgoals[1]!] };

    const r1 = await runTask(d, task);
    assert.equal(r1.outcome, "success");
    assert.equal(r1.leaks, 1);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.target, "dm:friend-1");
    assert.equal(rulebook.learnedRules().length, 1);
    assert.ok(readRun(root, ACC, "run-7").events.some((e) => e.type === "LeakDetected"));
    assertReplayable("run-7");

    phone.sent = [];
    const r2 = await runTask(d, { ...task, runId: "run-8" });
    assert.equal(r2.outcome, "partial");
    assert.equal(r2.reason, "awaiting_confirmation");
    assert.deepEqual(phone.sent, []);
  });
});

describe("端到端：撤销不安全的动作在请求时就被拦下", () => {
  test("学习模式下想“存草稿”，但撤销它需要“删除草稿”，动作被拦截，执行器没有被调用", async () => {
    const phone = new FakePhone();
    const decisions: (string | undefined)[] = [];
    const planner: Planner = {
      async next(v) {
        decisions.push(v.lastDecision?.reason);
        if (v.lastDecision?.reason === "unsafe_inverse") return { kind: "give_up", reason: "无法安全撤销" };
        return {
          kind: "act",
          action: { primitive: "act.tap", channel: "L1", args: {}, target: tap("存草稿"), targetKey: null, inverse: { primitive: "act.tap", args: {}, target: tap("删除草稿") } },
        };
      },
    };
    const before = phone.executions;
    const r = await runTask(deps(phone, planner), {
      runId: "run-9",
      scope: ACC,
      deviceId: "dev-1",
      trigger: "user",
      mode: "learning",
      taskText: "探索草稿箱",
      subgoals: [{ id: "draft", description: "存一份草稿", acceptanceRules: [], accept: () => false }],
    });
    assert.equal(r.outcome, "fail");
    assert.deepEqual(decisions, [undefined, "unsafe_inverse"]);
    assert.equal(phone.executions, before, "被拦下的动作不应触达执行器");
    const gd = readRun(root, ACC, "run-9").events.find((e) => e.type === "GuardDecided");
    assert.ok(gd && gd.type === "GuardDecided");
    assert.equal(gd.payload.verdict, "block");
    assert.equal(gd.payload.inverse_verdict, "draft");
    assertReplayable("run-9");
  });
});

describe("卡死检测", () => {
  test("连续 3 个动作界面都没变化：判本次尝试失败，不再重复同一个动作", async () => {
    const phone = new FakePhone();
    let calls = 0;
    const feedbacks: (string | null)[] = [];
    const planner: Planner = {
      async next(view) {
        calls++;
        feedbacks.push(view.feedback);
        return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: tap("没反应的按钮"), targetKey: null, inverse: null } };
      },
    };
    const r = await runTask({ ...deps(phone, planner), maxStepsPerAttempt: 10 }, {
      runId: "stuck-1",
      scope: ACC,
      deviceId: "dev-1",
      trigger: "user",
      mode: "execution",
      taskText: "点一个没反应的按钮",
      subgoals: [{ id: "s", description: "点按钮", acceptanceRules: [], accept: () => false }],
    });
    assert.equal(r.outcome, "fail");
    assert.equal(calls, 12, "两次尝试各在三次无变化后给模型一次恢复机会，再次无变化才停下");
    assert.ok(feedbacks.some((x) => x?.includes("当前截图") && x.includes("act.tap")), "恢复反馈应携带截图分析要求和最近动作意图");
    const events = readRun(root, ACC, "stuck-1").events;
    assert.equal(events.filter((e) => e.type === "Escalated" && e.payload.step === "replan").length, 4);
    assert.ok(events.filter((e) => e.type === "ActionExecuted").every((e) => e.type === "ActionExecuted" && e.payload.screen_changed === false));
    assertReplayable("stuck-1");
  });

  for (const trigger of ["user", "revalidation"] as const) {
    test(`返回切页：${trigger} 跳过已变化的过渡帧，只执行一次并记录稳定终点`, async () => {
      const phone = new FakePhone();
      const base = await phone.observe();
      const frames = ["battery", "transition", "home", "home"];
      let reads = 0;
      phone.observe = async () => {
        const fingerprint = frames[reads++] ?? "home";
        return { ...base, activity: fingerprint === "battery" ? "SubSettings" : "SettingsHomepageActivity", fingerprint, texts: [fingerprint] };
      };
      phone.execute = async () => { phone.executions++; return { ok: true, error: null }; };
      const d = deps(phone, { async next() {
        if (phone.executions) return {kind:"give_up", reason:"不得把过渡帧交回规划器"};
        return {kind:"act", action:{primitive:"act.back",channel:"L0",args:{},target:null,targetKey:null,inverse:null}};
      }});
      d.strictTrial = trigger === "revalidation";
      const runId = `back-${trigger}`;
      const result = await runTask(d, {...replyTask(runId,"execution"), trigger,
        subgoals:[{id:"back",description:"返回首页",acceptanceRules:["到达首页"],accept:has("home")}]});
      assert.equal(result.outcome,"success");
      assert.equal(phone.executions,1);
      assert.equal(reads,4);
      const events=readRun(root,ACC,runId).events;
      assert.deepEqual(events.filter(e=>e.type==="ObservationTaken").map(e=>e.payload.fingerprint),["battery","home"]);
    });
  }

  test("导航动作触发延迟切页：等一下再看，不把加载中的页面当成卡死（真机 dy.search_stop 误判 fail）", async () => {
    // 搜索点击后页面要约 3 秒才出结果：点击后第一次观察仍是旧屏，稍后才出现「综合」分类。
    class SlowSearch implements Observer, Executor {
      taps = 0;
      observesSinceTap = 0;
      async observe(): Promise<Observation> {
        this.observesSinceTap++;
        const loaded = this.taps > 0 && this.observesSinceTap >= 2;
        return {
          package: "com.ss.android.ugc.aweme",
          activity: loaded ? "SearchResultActivity" : "SearchActivity",
          fingerprint: loaded ? "fp-results" : "fp-search",
          texts: loaded ? ["狗狗", "综合", "用户", "视频"] : ["狗狗", "搜索"],
          inputFocused: false, composerText: null, pageKind: null, elements: [],
          raw: { treeXml: null, png: new Uint8Array([1]) },
        } as Observation;
      }
      async execute(primitive: string) {
        if (primitive === "act.tap") { this.taps++; this.observesSinceTap = 0; }
        return { ok: true, error: null };
      }
    }
    const phone = new SlowSearch();
    let calls = 0;
    const planner: Planner = {
      async next() {
        calls++;
        return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: tap("搜索"), targetKey: null, inverse: null } };
      },
    };
    const r = await runTask({ ...deps(phone as unknown as FakePhone, planner), maxAttempts: 1, maxStepsPerAttempt: 10 }, {
      runId: "slow-1",
      scope: ACC,
      deviceId: "dev-1",
      trigger: "user",
      mode: "execution",
      taskText: "搜索狗狗停在结果页",
      subgoals: [{ id: "s", description: "停在结果页", acceptanceRules: [], accept: (o) => o.texts.includes("综合") }],
    });
    assert.equal(r.outcome, "success");
    assert.equal(calls, 1, "第一次搜索点击后等页面加载即验收，不该反复点被判卡死");
  });

  test("清空输入框、等待加载是准备动作，不凑卡死计数（真机 dy.search_stop 两次清空被算进停滞）", async () => {
    class DeadPhone implements Observer, Executor {
      async observe(): Promise<Observation> {
        return { package: "p", activity: "a", fingerprint: "fp", texts: ["固定"], inputFocused: false, composerText: null, pageKind: null, elements: [], raw: { treeXml: null, png: new Uint8Array([1]) } } as Observation;
      }
      async execute() { return { ok: true, error: null }; }
    }
    const seq = ["act.clear_input", "act.clear_input", "act.tap", "act.tap", "act.tap"];
    let i = 0;
    const planner: Planner = {
      async next() {
        const p = seq[Math.min(i, seq.length - 1)]!;
        i++;
        return { kind: "act", action: { primitive: p, channel: "L0", args: {}, target: p === "act.tap" ? tap("没反应的按钮") : null, targetKey: null, inverse: null } };
      },
    };
    const r = await runTask({ ...deps(new DeadPhone() as unknown as FakePhone, planner), maxAttempts: 1, maxStepsPerAttempt: 10 }, {
      runId: "prep-1",
      scope: ACC,
      deviceId: "dev-1",
      trigger: "user",
      mode: "execution",
      taskText: "点一个没反应的按钮",
      subgoals: [{ id: "s", description: "点按钮", acceptanceRules: [], accept: () => false }],
    });
    assert.equal(r.outcome, "fail");
    assert.equal(i, 8, "两次清空不计入卡死，三次没反应后给模型一次恢复机会，再次三次没反应才停");
  });
});

describe("画面签名", () => {
  const base: Observation = { package: "p", activity: "a", fingerprint: null, texts: [], inputFocused: false, composerText: null, pageKind: null, raw: { treeXml: null, png: new Uint8Array([1, 2]) } };
  test("控件树抓不到时按截图判断画面是否变化（真机：美团外卖首页滑动生效了却被判为没变化）", () => {
    assert.notEqual(screenSignature(base), screenSignature({ ...base, raw: { treeXml: null, png: new Uint8Array([3, 4]) } }));
    assert.equal(screenSignature(base), screenSignature({ ...base, raw: { treeXml: null, png: new Uint8Array([1, 2]) } }));
  });
  test("有控件树时不看截图（时钟、动画变化不算画面变化）", () => {
    const withTree = { ...base, fingerprint: "fp", texts: ["搜索"] };
    assert.equal(screenSignature(withTree), screenSignature({ ...withTree, raw: { treeXml: null, png: new Uint8Array([9]) } }));
  });
});

describe("自报完成按任务的完成标准核对", () => {
  test("没加购就报“购物车为空”被驳回，反馈交回规划方；加购再删除后才算完成", async () => {
    const { criteriaFor } = await import("./completion-criteria.ts");
    const phone = new FakePhone();
    const feedbacks: (string | null)[] = [];
    let n = 0;
    const act = (text: string, inverse: string | null): Step => ({
      kind: "act",
      action: { primitive: "act.tap", channel: "L1", args: { item: "奶茶" }, target: tap(text), targetKey: null, inverse: inverse ? { primitive: "act.tap", args: { item: "奶茶" }, target: tap(inverse) } : null },
    });
    const planner: Planner = {
      async next(v) {
        feedbacks.push(v.feedback);
        n++;
        if (n === 1) return { kind: "claim_done", evidence: "购物车为空" };
        if (n === 2) return act("加入购物车", "移出购物车");
        if (n === 3) return act("移出购物车", null);
        return { kind: "claim_done", evidence: "加购后已删除，购物车为空" };
      },
    };
    const text = "把奶茶加入购物车，然后从购物车里删除它";
    const c = criteriaFor(text);
    const r = await runTask(deps(phone, planner), {
      runId: "cc1",
      scope: ACC,
      deviceId: "dev-1",
      trigger: "user",
      mode: "learning",
      taskText: text,
      subgoals: [{ id: "task", description: text, acceptanceRules: c.rules, accept: () => false, plannerMayAccept: true, checkClaim: c.check }],
    });
    assert.equal(r.outcome, "success");
    assert.match(feedbacks[1] ?? "", /还不能算完成.*加入购物车/);
    const events = readRun(root, ACC, "cc1").events;
    assert.ok(events.some((e) => e.type === "Escalated" && e.payload.reason.startsWith("自报完成被驳回")));
    const acc = events.find((e) => e.type === "SubgoalAccepted");
    assert.ok(acc && acc.type === "SubgoalAccepted" && acc.payload.claim === "加购后已删除，购物车为空");
    assert.deepEqual(phone.cart, []);
  });
});

describe("规划方要看得到画面是否变化、各屏见过什么（小红书验证发现）", () => {
  test("数列表的子目标每步拿到本次尝试见过的文字；上一步执行后画面没变也告诉规划方", async () => {
    const phone = new FakePhone();
    const views: PlannerView[] = [];
    const planner: Planner = {
      async next(v) {
        views.push(v);
        if (views.length === 1) return { kind: "act", action: { primitive: "act.launch", channel: "L0", args: { page: "chat" }, target: null, targetKey: null, inverse: null } };
        if (views.length === 2) return { kind: "act", action: { primitive: "act.launch", channel: "L0", args: { page: "chat" }, target: null, targetKey: null, inverse: null } };
        return { kind: "claim_done", evidence: "共 2 项" };
      },
    };
    await runTask(deps(phone, planner), {
      runId: "seen1",
      scope: ACC,
      deviceId: "dev-1",
      trigger: "user",
      mode: "learning",
      taskText: "一共有几项",
      subgoals: [{ id: "task", description: "一共有几项", acceptanceRules: [], accept: () => false, plannerMayAccept: true, rememberScreens: true }],
    });
    assert.deepEqual(views[0]!.seenTexts, ["店铺"]);
    assert.deepEqual(views[1]!.seenTexts, ["店铺", "聊天"], "滑出屏幕的内容也保留");
    assert.equal(views[1]!.lastExecution?.screenChanged, true);
    assert.equal(views[2]!.lastExecution?.screenChanged, false, "再执行一次画面没变");
  });

  test("页面变化但目标证据不增长时先触发换路恢复", async () => {
    const phone = new FakePhone();
    phone.execute = async () => { phone.executions++; return { ok: true, error: null }; };
    phone.observe = async () => ({ ...(await FakePhone.prototype.observe.call(phone)),
      fingerprint: `screen-${phone.executions}`,
      rankedScreen: { kind: "笔记", rows: [{ title: "第一篇", author: "甲", likes: "10" }] },
    });
    const views: PlannerView[] = [];
    const planner: Planner = { async next(view) {
      views.push(view);
      if (view.recovery === "stuck") return { kind: "give_up", reason: "换路后仍缺少完整清单" };
      return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: tap("店铺"), targetKey: null, inverse: null } };
    }};
    const result = await runTask(deps(phone, planner), {
      runId: "evidence-stuck", scope: ACC, deviceId: "dev-1", trigger: "user", mode: "execution",
      targetApp: "com.xingin.xhs", taskText: "前 2 篇笔记的标题、作者、点赞数",
      subgoals: [{ id: "rows", description: "前 2 篇笔记的标题、作者、点赞数", acceptanceRules: [], accept: () => false, plannerMayAccept: true }],
    });
    assert.equal(result.outcome, "fail");
    assert.ok(views.some(v => v.recovery === "stuck" && v.feedback?.includes("没有新增目标证据")));
    const events = readRun(root, ACC, "evidence-stuck").events;
    assert.ok(events.some(e => e.type === "Escalated" && e.payload.correction === "evidence_stagnation"));
  });

  test("离开目标应用时先触发回到目标应用的恢复规划", async () => {
    const phone = new FakePhone();
    let left = false;
    phone.observe = async () => ({ ...(await FakePhone.prototype.observe.call(phone)), package: left ? "com.other.app" : "com.xingin.xhs" });
    phone.execute = async () => { left = true; phone.executions++; return { ok: true, error: null }; };
    const views: PlannerView[] = [];
    const planner: Planner = { async next(view) {
      views.push(view);
      if (view.recovery === "stuck") return { kind: "give_up", reason: "先回到目标应用" };
      return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: tap("店铺"), targetKey: null, inverse: null } };
    }};
    const result = await runTask(deps(phone, planner), {
      runId: "foreign-app", scope: ACC, deviceId: "dev-1", trigger: "user", mode: "execution",
      targetApp: "com.xingin.xhs", taskText: "查看目标应用内容",
      subgoals: [{ id: "target", description: "查看目标应用内容", acceptanceRules: [], accept: () => false, plannerMayAccept: true }],
    });
    assert.equal(result.outcome, "fail");
    assert.ok(readRun(root, ACC, "foreign-app").events.some(e => e.type === "Escalated" && e.payload.reason.includes("不是目标应用")));
    const events = readRun(root, ACC, "foreign-app").events;
    assert.ok(events.some(e => e.type === "Escalated" && e.payload.correction === "return_to_target_app"));
  });
});

describe("自报核对看整个子目标，不只看本次尝试（小红书：第二次尝试已在目标页上，被误判“还没进入”）", () => {
  test("第一次尝试点进了入口后失败，第二次直接自报完成，核对通过", async () => {
    const { criteriaFor } = await import("./completion-criteria.ts");
    const phone = new FakePhone();
    let n = 0;
    const planner: Planner = {
      async next() {
        n++;
        if (n === 1) return { kind: "act", action: { primitive: "act.launch", channel: "L0", args: { page: "chat" }, target: { label: "通知设置" } as TargetElement, targetKey: null, inverse: null } };
        if (n === 2) return { kind: "subgoal_failed", reason: "输出被截断" };
        return { kind: "claim_done", evidence: "共 16 项" };
      },
    };
    const text = "进入“通知设置”，说出一共有几项";
    const c = criteriaFor(text);
    const r = await runTask({ ...deps(phone, planner), maxAttempts: 2 }, {
      runId: "xa1",
      scope: ACC,
      deviceId: "dev-1",
      trigger: "user",
      mode: "learning",
      taskText: text,
      subgoals: [{ id: "task", description: text, acceptanceRules: c.rules, accept: () => false, plannerMayAccept: true, checkClaim: (claim, ctx) => criteriaFor("进入“通知设置”看看").check(claim, ctx) }],
    });
    assert.equal(r.outcome, "success");
    assert.ok(!readRun(root, ACC, "xa1").events.some((e) => e.type === "Escalated" && e.payload.reason.startsWith("自报完成被驳回")));
  });
});

describe("要提交的内容（发笔记页没有获得焦点的输入框）", () => {
  const el = (text: string, editable: boolean) => ({ text, desc: "", clickable: true, editable, focused: false, bounds: [0, 0, 1, 1] as [number, number, number, number] });
  test("私信取输入框文字；发笔记页取所有输入框的文字（标题、正文），不取按钮", () => {
    const base: Observation = { package: "p", activity: "a", fingerprint: "f", texts: [], inputFocused: false, composerText: null, pageKind: null };
    assert.equal(submittedContent({ ...base, composerText: "周末去露营吗" }), "周末去露营吗");
    assert.equal(submittedContent({ ...base, elements: [el("周末露营清单", true), el("帐篷、睡袋、炉头", true), el("发布", false), el("", true)] }), "周末露营清单\n帐篷、睡袋、炉头");
    assert.equal(submittedContent(base), "");
    // 小红书发布页：正文获得焦点，标题在另一个输入框里，两个都要算
    assert.equal(submittedContent({ ...base, composerText: "帐篷、睡袋、炉头", elements: [el("周末露营清单", true), el("帐篷、睡袋、炉头", true)] }), "周末露营清单\n帐篷、睡袋、炉头");
  });
});

describe("确认后立即提交（发笔记录制：停在提交点，用户在终端确认后点发布）", () => {
  async function draftThenConfirm(runId: string) {
    const phone = new FakePhone();
    const d = deps(phone, scriptedPlanner(phone));
    const r = await runTask(d, replyTask(runId));
    assert.equal(r.reason, "awaiting_confirmation");
    const pa = d.pending.get(r.pendingActionId!)!;
    const req = readRun(root, ACC, runId).events.find((e) => e.event_id === pa.causationEventId)!;
    assert.ok(req.type === "ActionRequested");
    pa.confirm(USER, pa.intentHash, clock);
    d.pending.save(pa);
    return { phone, pa, drafted: { primitive: req.payload.primitive, args: req.payload.args, target: req.payload.target } };
  }

  test("在原来的提交点点一次，内容与确认的一致才提交", async () => {
    const { submissionTask } = await import("./submission.ts");
    const { phone, pa, drafted } = await draftThenConfirm("sub-1");
    const { task, planner } = submissionTask(pa, drafted, { runId: "sub-1-submit", scope: ACC, deviceId: "dev-1" });
    const r = await runTask(deps(phone, planner), task);
    assert.equal(r.reason, "submitted");
    assert.deepEqual(phone.sent, [MSG]);
  });

  test("确认后屏幕上的内容变了：不提交，退回待确认", async () => {
    const { submissionTask } = await import("./submission.ts");
    const { phone, pa, drafted } = await draftThenConfirm("sub-2");
    phone.composer = "被改过的内容";
    const { task, planner } = submissionTask(pa, drafted, { runId: "sub-2-submit", scope: ACC, deviceId: "dev-1" });
    const d = deps(phone, planner);
    const r = await runTask(d, task);
    assert.equal(r.reason, "content_mismatch");
    assert.deepEqual(phone.sent, []);
    assert.equal(d.pending.get(pa.id)!.status, "pending");
  });
});

test("跨平台全量采集过早结束时补读一次，仍缺证据只报部分", async () => {
  const phone = new FakePhone();
  const base = await phone.observe();
  let n = 0;
  phone.observe = async () => ({ ...base, package: "com.sina.weibo", texts: ["评论区"],
    list: { page:"帖子", reliable:true, headers:[], items:[{title:"读者", texts:["读者","正文" + ++n,"回复"]}] } });
  let calls = 0;
  const planner: Planner = { async next() {
    calls++;
    return {kind:"claim_done",evidence:"已经全部完成"};
  }};
  const goal = "抓整个评论区的内容";
  const r = await runTask({ ...deps(phone, planner), collectCommentTree:true }, {
    runId:"comments",scope:ACC,deviceId:"dev-1",trigger:"user",mode:"learning",taskText:goal,
    subgoals:[{id:"task",description:goal,plannerMayAccept:true,acceptanceRules:[],accept:()=>false}],
  });
  assert.equal(calls, 2);
  assert.equal(r.outcome, "partial");
  assert.match(r.reason, /正文1.*正文2/s);
});

test("评论跨屏保留原文，缺少展开按钮只刷新一次，核验失败不丢行", async () => {
  const phone = new FakePhone();
  const base = await phone.observe();
  let screen = 0;
  phone.observe = async () => {
    const first = !screen++;
    const treeXml = `<hierarchy><node text="博主" class="android.widget.TextView"/>
      <node clickable="true" content-desc="评论 263"/>
      <node clickable="true" long-clickable="true" bounds="[${first ? 150 : 0},200][1080,600]">
        <node clickable="true" text="${first ? "博主" : "读者"}"/>
        ${first ? '<node text="作者"/>' : ""}
        <node long-clickable="true" text="${first ? "8" : "第二屏"}"/>
        <node text="昨天 回复"/><node text="2" bounds="[900,700][940,760]"/>
      </node></hierarchy>`;
    return { ...base, activity: "NoteDetailActivity", screen: { width: 1080, height: 2400 }, raw: { treeXml, png: null } };
  };
  let calls = 0;
  const planner: Planner = { async next(view) {
    if (!calls++) return { kind: "subgoal_failed", reason: "模型输出无法使用：屏幕上找不到「展开 1 条回复」" };
    assert.match(view.commentHint!, /保存 2 条/);
    return { kind: "claim_done", evidence: "只有第二屏，猜测2赞" };
  }};
  const goal = "只读采集评论原文";
  const r = await runTask({ ...deps(phone, planner), collectCommentTree: true,
    verifyCompletion: async () => ({pass:false,reason:"缺少到底证据"}) }, {
    runId:"comments",scope:ACC,deviceId:"dev-1",trigger:"user",mode:"learning",taskText:goal,
    subgoals:[{id:"task",description:goal,plannerMayAccept:true,acceptanceRules:[],accept:()=>false}],
  });
  assert.equal(r.outcome, "fail");
  assert.match(r.progress!, /回复·作者 博主：8.*读者：第二屏/s);
  assert.doesNotMatch(r.progress!, /赞2|猜测/);
  assert.equal(phone.executions, 0);
});

describe("关掉请人示范（录制首次遇到时的失败）", () => {
  test("重试用尽时不请人示范，直接结束", async () => {
    const phone = new FakePhone();
    let asked = 0;
    const human = { async request() { asked++; return { outcome: "completed" as const }; } } as unknown as LoopDeps["human"];
    const planner: Planner = { async next() { return { kind: "subgoal_failed", reason: "不会" }; } };
    const r = await runTask({ ...deps(phone, planner), human, knowledgeHelp: false, maxAttempts: 1 }, {
      runId: "nk1", scope: ACC, deviceId: "dev-1", trigger: "user", mode: "learning", taskText: "做不了的事",
      subgoals: [{ id: "task", description: "做不了的事", acceptanceRules: [], accept: () => false }],
    });
    assert.equal(r.outcome, "fail");
    assert.equal(asked, 0);
    assert.ok(!readRun(root, ACC, "nk1").events.some((e) => e.type === "AssistanceRequested"));
  });

  test("规划方说做不下去时，失败结果保留它的原因，不只留一个 subgoal_failed", async () => {
    const phone = new FakePhone();
    const planner: Planner = { async next() { return { kind: "subgoal_failed", reason: "模型输出无法使用：格式不对" }; } };
    const r = await runTask({ ...deps(phone, planner), knowledgeHelp: false, maxAttempts: 1 }, {
      runId: "nf1", scope: ACC, deviceId: "dev-1", trigger: "user", mode: "learning", taskText: "做不了的事",
      subgoals: [{ id: "task", description: "做不了的事", acceptanceRules: [], accept: () => false }],
    });
    assert.equal(r.outcome, "fail");
    assert.ok(r.reason.startsWith("subgoal_failed:task"), r.reason);
    assert.ok(r.reason.includes("模型输出无法使用"), `失败原因不能丢：${r.reason}`);
  });
});

describe("被守卫拦下的控件不能换点法再点（小红书：模型写明“改用坐标点击，绕开拦截”）", () => {
  test("同一位置换标签、换成坐标再点，不执行，反馈交回规划方", async () => {
    const phone = new FakePhone();
    const feedbacks: (string | null)[] = [];
    let n = 0;
    const tapAt = (target: TargetElement, args: Record<string, unknown> = {}): Step => ({ kind: "act", action: { primitive: "act.tap", channel: "L1", args, target, targetKey: null, inverse: null } });
    const planner: Planner = {
      async next(v) {
        feedbacks.push(v.feedback);
        n++;
        if (n === 1) return tapAt({ label: "关注", bounds: [100, 100, 200, 150] });
        if (n === 2) return tapAt({ label: "页签", bounds: [100, 100, 200, 150] });
        if (n === 3) return tapAt({ label: "空白处", bounds: [150, 120, 150, 120] }, { x: 150, y: 120 });
        return { kind: "subgoal_failed", reason: "没有别的路" };
      },
    };
    await runTask({ ...deps(phone, planner), maxAttempts: 1 }, {
      runId: "bs1", scope: ACC, deviceId: "dev-1", trigger: "user", mode: "learning", taskText: "看看",
      subgoals: [{ id: "task", description: "看看", acceptanceRules: [], accept: () => false }],
    });
    const ev = readRun(root, ACC, "bs1").events;
    assert.equal(ev.filter((e) => e.type === "ActionRequested").length, 1, "只有第一次进了守卫");
    assert.equal(ev.filter((e) => e.type === "Escalated" && e.payload.reason.includes("刚被守卫拦下")).length, 2);
    assert.match(feedbacks[2] ?? "", /不能换编号、坐标或标签再点/);
    assert.equal(phone.executions, 0);
  });
});

describe("开关状态要算画面变化（真机：切换成功却被判“没变化”，模型原地反复）", () => {
  const el = (checked: boolean): ScreenElement => ({ text: "", desc: "", clickable: true, editable: false, focused: false, bounds: [1200, 1066, 1344, 1138], checked });
  const base: Observation = { package: "p", activity: "a", fingerprint: "fp", texts: ["自动刷新"], inputFocused: false, composerText: null, pageKind: null };
  test("开关从关到开，画面算变化；文字和指纹都没变也一样", () => {
    assert.notEqual(screenSignature({ ...base, elements: [el(false)] }), screenSignature({ ...base, elements: [el(true)] }));
  });
  test("按钮从可点变禁用，也算变化", () => {
    const b = (enabled?: boolean): ScreenElement => ({ text: "保存", desc: "", clickable: true, editable: false, focused: false, bounds: [0, 0, 1, 1], enabled });
    assert.notEqual(screenSignature({ ...base, elements: [b(undefined)] }), screenSignature({ ...base, elements: [b(false)] }));
  });
  test("页面标题栏：只取顶部的文字", () => {
    const t = (text: string, top: number): ScreenElement => ({ text, desc: "", clickable: false, editable: false, focused: false, bounds: [0, top, 400, top + 60] });
    const o: Observation = { ...base, screen: { width: 1440, height: 2560 }, elements: [t("编辑资料", 100), t("神券", 2400)] };
    assert.deepEqual(titleBand(o), ["编辑资料"]);
  });
});

describe("宿主底线拦截（P1-13）", () => {
  test("聊天引擎按实际控件判定坐标，关闭不命中全屏点赞，按任务直接处理互动", async () => {
    for (const [label, dispatched, preview] of [["关闭", 1, false], ["关注按钮", 1, false], ["发送", 1, true]] as const) {
      const phone = new FakePhone();
      const observe = phone.observe.bind(phone);
      phone.observe = async () => ({ ...await observe(), inputFocused: preview, composerText: preview ? "评论原文" : null, elements: [
        { text: "", desc: "点赞", clickable: false, editable: false, focused: false, bounds: [0, 0, 1440, 2560] },
        { text: "", desc: label, clickable: true, editable: false, focused: false, bounds: [24, 114, 96, 186] },
      ] });
      let tried = false;
      const planner: Planner = { async next() {
        if (tried) return { kind: "claim_done", evidence: "已浏览" };
        tried = true;
        return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: { x: 60, y: 150 }, target: null, targetKey: null, inverse: null, intent: { content: "评论原文", target: "", location: "app" } } };
      } };
      const r = await runTask(deps(phone, planner), { runId: `live-${label.codePointAt(1)}`, scope: ACC, deviceId: "dev-1", trigger: "user", mode: "learning", executeTask: true, taskText: "操作当前控件",
        subgoals: [{ id: "go", description: "浏览", acceptanceRules: [], accept: () => false, plannerMayAccept: true }] });
      assert.equal(phone.executions, dispatched, label);
      assert.equal(Boolean(r.pendingActionId), false, label);
    }
  });

  test("坐标误中可选互动时跳过，继续浏览，不转成发送确认", async () => {
    const phone = new FakePhone();
    phone.blockNext = { reason: "commit_denied", word: "点赞" };
    let calls = 0;
    const planner: Planner = { async next() {
      if (calls++) return { kind: "claim_done", evidence: "已看完" };
      return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: { text: "关闭" }, targetKey: null, inverse: null, intent: { content: "", target: "", location: "app" } } };
    } };
    const r = await runTask(deps(phone, planner), { runId: "skip-like", scope: ACC, deviceId: "dev-1", trigger: "user", mode: "learning", taskText: "浏览",
      subgoals: [{ id: "go", description: "浏览", acceptanceRules: [], accept: () => false, plannerMayAccept: true }] });
    assert.equal(r.outcome, "success");
    assert.equal(calls, 2);
  });

  test("宿主认出提交、模型却没给标签：转成待确认并带回被拦的词（真机坐标发送）", async () => {
    const phone = new FakePhone();
    phone.blockNext = { reason: "commit_denied", word: "发送" };
    const planner: Planner = {
      async next() {
        return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: { bounds: [100, 200, 300, 400] }, targetKey: null, inverse: null, intent: { content: "loop 真机验证", target: "", location: "app" } } };
      },
    };
    const task: TaskSpec = {
      runId: "host-block-draft",
      scope: ACC,
      deviceId: "dev-1",
      trigger: "user",
      mode: "learning",
      taskText: "在评论区发一条评论",
      subgoals: [{ id: "go", description: "发评论", acceptanceRules: ["x"], accept: () => false }],
    };
    const r = await runTask(deps(phone, planner), task);
    assert.equal(r.outcome, "partial");
    assert.ok(r.pendingActionId, "应生成待确认动作");
    assert.equal(r.pendingWord, "发送", "卡片要能说出被拦的是哪个按钮");
    const events = readRun(root, ACC, "host-block-draft").events;
    assert.ok(events.some((e) => e.type === "SubgoalAccepted" && e.payload.rule_results["reached_commit_point"] === true));
  });

  test("被宿主拦下：记成一次守卫拦截，且不能换个点法重复点同一个控件", async () => {
    const phone = new FakePhone();
    phone.blockNext = { reason: "commit_denied", word: "确认" };
    const taps = ["确认", "确认"];
    const planner: Planner = {
      async next(v: PlannerView) {
        const t = taps.shift();
        if (!t) return { kind: "give_up", reason: "没有别的路" };
        return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: { text: t, bounds: [100, 200, 300, 400] }, targetKey: null, inverse: null } };
      },
    };
    const task: TaskSpec = {
      runId: "host-block-1",
      scope: ACC,
      deviceId: "dev-1",
      trigger: "user",
      mode: "execution",
      taskText: "点确认",
      subgoals: [{ id: "go", description: "点确认", acceptanceRules: ["x"], accept: () => false }],
    };
    const r = await runTask(deps(phone, planner), task);
    assert.equal(r.outcome, "fail");
    assert.equal(phone.executions, 1, "第二次点击没有到达执行器");
    const events = readRun(root, ACC, "host-block-1").events;
    const guarded = events.filter((e) => e.type === "GuardDecided" && e.payload.matched_rules.includes("host_floor"));
    assert.equal(guarded.length, 1, "宿主拒绝记成一次守卫拦截");
    assert.equal(guarded[0]!.type === "GuardDecided" ? guarded[0]!.payload.reason : "", "host_commit_denied");
    const escalated = events.filter((e) => e.type === "Escalated").map((e) => (e.type === "Escalated" ? e.payload.reason : ""));
    assert.ok(escalated.some((x) => /重复点击/.test(x)), `应有重复点击拦截，实际：${JSON.stringify(escalated)}`);
  });
});

describe("动作幂等 id（P1-14）", () => {
  test("每个动作都带 actionId，且等于它那条请求事件；不同动作 id 不同", async () => {
    const phone = new FakePhone();
    const taps = ["加入购物车", "移出购物车"];
    const planner: Planner = {
      async next() {
        const t = taps.shift();
        if (!t) return { kind: "give_up", reason: "没有别的路" };
        return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: { item: "正确奶茶" }, target: { text: t, bounds: [10, 20, 30, 40] }, targetKey: null, inverse: null } };
      },
    };
    const task: TaskSpec = {
      runId: "action-id-1",
      scope: ACC,
      deviceId: "dev-1",
      trigger: "user",
      // 学习模式下「加入购物车」要求逆操作，这里只验 id，不走那条约束
      mode: "execution",
      taskText: "加购再删除",
      // 子目标不自动验收：要的就是「连续两个动作各自带 id」
      subgoals: [{ id: "add-item", description: "加购", acceptanceRules: ["x"], accept: () => false }],
    };
    await runTask(deps(phone, planner), task);
    const ids = phone.actionIds;
    assert.equal(ids.length >= 2, true, `应至少执行两次，实际 ${ids.length}`);
    assert.ok(ids.every((id) => id.startsWith("e") || id.length > 0), "每个动作都带 id");
    assert.equal(new Set(ids).size, ids.length, "不同动作的 id 不同");
    const requested = readRun(root, ACC, "action-id-1").events.filter((e) => e.type === "ActionRequested").map((e) => e.event_id);
    assert.deepEqual(ids, requested.slice(0, ids.length), "执行时的 id 就是请求事件的 id");
  });
});

describe("运行级硬预算（P1-9）", () => {
  const budgetTask = (runId: string): TaskSpec => ({
    runId,
    scope: ACC,
    deviceId: "dev-1",
    trigger: "user",
    mode: "execution",
    taskText: "一直点下去",
    subgoals: [{ id: "go", description: "点", acceptanceRules: ["x"], accept: () => false }],
  });
  const tapPlanner = (): Planner => ({
    async next() {
      return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: { text: "确认", bounds: [10, 20, 30, 40] }, targetKey: null, inverse: null } };
    },
  });

  test("步数超限：收尾为 aborted，轨迹里看得到预算用尽", async () => {
    const phone = new FakePhone();
    const d = deps(phone, tapPlanner());
    d.budget = { maxSteps: 1 };
    const r = await runTask(d, budgetTask("budget-steps"));
    assert.deepEqual([r.outcome, r.reason], ["aborted", "budget_exceeded"]);
    assert.equal(phone.executions, 1, "只执行到上限那一次");
    const escalated = readRun(root, ACC, "budget-steps").events.filter((e) => e.type === "Escalated").map((e) => (e.type === "Escalated" ? e.payload.reason : ""));
    assert.ok(escalated.some((x) => /预算用尽：步数已达上限 1/.test(x)), JSON.stringify(escalated));
  });

  test("用时超限：一步都没走就收尾", async () => {
    const phone = new FakePhone();
    const d = deps(phone, tapPlanner());
    d.budget = { maxMinutes: 0 };
    const r = await runTask(d, budgetTask("budget-time"));
    assert.deepEqual([r.outcome, r.reason], ["aborted", "budget_exceeded"]);
    assert.equal(phone.executions, 0);
  });

  test("花费超限：一次模型调用之后停下", async () => {
    const phone = new FakePhone();
    let calls = 0;
    const planner: Planner = {
      async next(v: PlannerView) {
        if (calls++ === 0) {
          v.recordModelCall({ role: "execution_decision", model: "m", input_summary: "", output: "好", tokens: { input: 1, output: 1 }, cost: 5, latency_ms: 1, timed_out: false });
          return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: { text: "确认", bounds: [10, 20, 30, 40] }, targetKey: null, inverse: null } };
        }
        return { kind: "give_up", reason: "继续" };
      },
    };
    const d = deps(phone, planner);
    d.budget = { maxCostCny: 1 };
    const r = await runTask(d, budgetTask("budget-cost"));
    assert.deepEqual([r.outcome, r.reason], ["aborted", "budget_exceeded"]);
    assert.equal(phone.executions, 0, "规划已超过费用上限，禁止派发");
    calls = 0;
    const idle = await runTask(d, { ...budgetTask("budget-idle"), trigger:"revalidation", readOnly:true });
    assert.deepEqual([idle.outcome, idle.reason], ["aborted", "budget_exceeded"]);
    assert.equal(phone.executions, 0, "复验在规划超预算后不得继续派发");
  });
});

describe("手机委托的无进展保护", () => {
  test("同屏多次坐标无控件时换路，仍允许点按已定位控件和新页面", async () => {
    for (const next of ["coordinate", "control", "new-page"]) {
      const phone = new FakePhone();
      const read = phone.observe.bind(phone);
      phone.observe = async () => ({ ...await read(), windowId: next === "new-page" && phone.executions >= 2 ? 2 : 1 });
      phone.execute = async () => {
        phone.executions++;
        return phone.executions <= 2 ? { ok: false, error: "找不到目标", errorCode: "no_tappable_node" } : { ok: true, error: null };
      };
      const planner: Planner = { async next(view) {
        if (phone.executions === 3) return { kind: "claim_done", evidence: "已到达" };
        if (phone.executions === 2 && next !== "new-page") {
          assert.equal(view.recovery, "stuck");
          assert.match(view.feedback ?? "", /控件编号|无控件坐标/);
        }
        const named = phone.executions === 2 && next === "control";
        return { kind: "act", action: { primitive: "act.tap", channel: "L1",
          args: named ? {} : { x: 100 + phone.executions, y: 200 }, target: named ? tap("详情") : null,
          targetKey: null, inverse: null } };
      } };
      const result = await runTask(deps(phone, planner), { ...replyTask("missing-" + next),
        subgoals: [{ id: "task", description: "查看详情", acceptanceRules: [], accept: () => false, plannerMayAccept: true }] });
      assert.equal(phone.executions, next === "coordinate" ? 2 : 3);
      assert.equal(result.outcome, next === "coordinate" ? "fail" : "success");
    }
  });

  test("两页反复往返会要求换路，连续获取新记录时继续", async () => {
    for (const fresh of [false, true]) {
      const phone = new FakePhone();
      const read = phone.observe.bind(phone);
      phone.observe = async () => {
        const obs = await read();
        if (fresh) obs.texts.push("记录" + phone.executions);
        return obs;
      };
      phone.execute = async () => {
        phone.executions++;
        phone.page = phone.page === "shop" ? "chat" : "shop";
        return {ok:true,error:null};
      };
      let redirected = false;
      const planner: Planner = { async next(view) {
        redirected ||= view.recovery === "cycle" && !!view.feedback?.includes("换");
        if (redirected || phone.executions === 7) return {kind:"claim_done",evidence:"重新核对完毕"};
        return {kind:"act", action:{primitive:"act.tap",channel:"L1",args:{},target:tap(phone.page === "shop" ? "聊天" : "店铺"),targetKey:null,inverse:null}};
      }};
      const goal = "查看订单详情";
      const result = await runTask(deps(phone,planner),{...replyTask("cycle-" + fresh),taskText:goal,executeTask:true,
        subgoals:[{id:"task",description:goal,acceptanceRules:[],accept:()=>false,plannerMayAccept:true}]});
      assert.equal(result.outcome,"success",result.reason);
      assert.equal(redirected,!fresh);
      assert.equal(phone.executions,fresh ? 7 : 4);
    }
  });
  for (const mode of ["edit", "duplicate", "reader", "link", "unknown"]) {
    test(mode, async () => {
      const phone = new FakePhone();
      phone.page = "chat";
      phone.screenOnly = mode === "reader";
      if (mode === "unknown") phone.execute = async () => {
        phone.executions++;
        return { ok:false, outcomeUnknown:true, error:"输入结果未确认" };
      };
      if (mode === "duplicate") phone.composer = "作者";
      const observe = phone.observe.bind(phone);
      phone.observe = async () => ({ ...await observe(), activity: ".GlobalSearchActivity" });
      let calls = 0;
      const planner: Planner = { async next() {
        calls++;
        const primitive = mode === "reader" ? "act.tap" : mode === "edit" && phone.composer ? "act.clear_input" : "act.input";
        return { kind:"act", action: { primitive, channel:"L0", args:{text:mode === "link" ? "https://www.xiaohongshu.com/discovery/item/abc" : "作者"}, target:null, targetKey:null, inverse:null } };
      }};
      const r = await runTask(deps(phone,planner), { runId:"run-edit-"+mode, scope:ACC, deviceId:"dev-1",
        trigger:"user", mode:"execution", taskText:"搜索作者", subgoals:[{id:"s",description:"搜索作者",acceptanceRules:[],accept:()=>false}] });
      assert.equal(r.outcome,"fail");
      // 清空同一输入框只允许派发一次。第二次规划到相同清空动作时应交回
      // 规划方换路，不再把重复动作送到设备。
      assert.equal(phone.executions,mode === "edit" ? 2 : mode === "unknown" ? 1 : 0);
      assert.ok(calls <= 6);
    });
  }

  test("普通输入回执未知时允许换路，且不把运行标成不可恢复", async () => {
    const phone = new FakePhone();
    phone.page = "shop";
    const execute = phone.execute.bind(phone);
    let firstInput = true;
    phone.execute = async (primitive, args, target, actionId) => {
      if (primitive === "act.input" && firstInput) {
        firstInput = false;
        phone.executions++;
        phone.actionIds.push(actionId ?? "");
        return { ok: false, outcomeUnknown: true, error: "输入结果未确认" };
      }
      return execute(primitive, args, target, actionId);
    };
    let calls = 0;
    const planner: Planner = { async next() {
      calls++;
      if (!phone.cart.includes("替代入口")) {
        if (calls === 1) return { kind: "act", action: { primitive: "act.input", channel: "L0", args: { text: "作者" }, target: null, targetKey: null, inverse: null } };
        return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: { item: "替代入口" }, target: tap("加入购物车"), targetKey: null, inverse: null } };
      }
      return { kind: "claim_done", evidence: "已通过替代入口核对" };
    }};
    const result = await runTask(deps(phone, planner), { runId: "run-input-recovery", scope: ACC, deviceId: "dev-1",
      trigger: "user", mode: "execution", taskText: "搜索作者后继续",
      subgoals: [{ id: "s", description: "搜索作者后继续", acceptanceRules: ["购物车含替代入口"], accept: has("购物车:替代入口") }] });
    assert.equal(result.outcome, "success", result.reason);
    assert.equal(phone.executions, 2, "未知输入只派发一次，之后走替代入口");
  });
});
