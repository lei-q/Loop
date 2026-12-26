/**
 * 按任务定完成标准：自由任务没有可写成规则的完成标志，只能让规划方自报完成。
 * 自报完成在真机上出现过 6 次假成功（第 27、28 次探路），全是“只看了一部分就报完成”或“没做到就报完成”。
 * 这里按任务描述识别任务类型，给出该类任务的完成标准（展示给规划方），
 * 并在规划方自报完成时，用轨迹里能核对的证据核对一遍；不满足就把原因交回规划方继续做。
 *
 * 只做“能用轨迹核对”的最低要求，核对通过不等于真的完成，运行后仍由裁判核实。
 */

import { checkRanked, rankedRequest, rankedRule } from "./ranked-results.ts";

/** 子目标里执行过的一个动作（自报核对用）。 */
export interface TrailStep {
  primitive: string;
  args: Record<string, unknown>;
  /** 点的是什么：控件文字、描述，或坐标点击时规划方写的说明。 */
  label: string | null;
  ok: boolean;
  screenChanged: boolean;
  /** 动作之后画面上的文字。 */
  textsAfter: readonly string[];
  /** 动作之后这一屏的列表条目（数列表时按它判断“有没有滑出新条目”）。 */
  itemsAfter?: readonly string[];
}

export interface ClaimContext {
  /** 这个子目标里执行过的动作（跨尝试），按时间顺序。 */
  trail: readonly TrailStep[];
  /** 自报时画面上的文字。 */
  textsNow: readonly string[];
  /** 自报时页面顶部（标题栏）的文字；判断“已经在目标页面上”只认这一处。 */
  topTexts?: readonly string[];
}

export type TaskKind = "count" | "amount" | "add_then_remove" | "open_entry" | "open_profile";

export interface CompletionCriteria {
  kinds: TaskKind[];
  /** 展示给规划方的完成标准。 */
  rules: string[];
  /** 是否要规划方记住各屏看到的内容（数列表）。 */
  rememberScreens: boolean;
  /** 核对自报：返回不满足的原因（交回规划方），满足返回 null。 */
  check(claim: string, ctx: ClaimContext): string | null;
}

/** 数列表：要滑到底数完。 */
const COUNT = /几个|几张|几条|几家|几部|多少个|多少张|多少条|多少家|一共|共有/;
/** 读数量：页面上通常直接显示（银行卡 3、月售 1000+），只要求回答里有数字（真机离线回放：按数列表核对会误驳 3 次真成功）。 */
const AMOUNT = /数量/;
const ADD = /加入购物车|加购/;
const REMOVE = /删除|移除|清空|删掉|移出/;
// 只识别紧接导航动词的引号目标，或「打开某处的“入口”」。匹配不到就不额外设入口门槛。
const OPEN_TARGET = /(?:打开|进入)\s*(?:[^，,；;。！？!?：:\n“"「」”]{1,24}的\s*)?$/;
const NEGATED_OPEN = /(?:不|别|勿|禁止|无需|无须|避免|不能|不可)(?:要|用|得|允许|擅自|主动|再|去)*\s*(?:打开|进入|点开|进|看看|查看|浏览)/;
/** 列表已经到底的文字（不同 app 的说法）。 */
const LIST_END = /没有更多|到底了|已经到底|已显示全部|已加载全部|没有更多了|暂无更多/;
/** 加购动作的标签：文字按钮，或只有“+”号的图标（坐标点击时由规划方写明）。 */
const ADD_LABEL = /加入购物车|加购|^[+＋]$|^加$|选规格/;

const GENERAL = "回答里写出任务要的具体信息；这些信息必须是你在屏幕上实际看到的";

/** 要求进入某个账号的主页（不只是在搜索/列表页读卡片）。「首页」太泛（在首页办事、回首页），只认「主页」。 */
const PROFILE_NAV = /(?:打开|进入|点开|进|看看|查看|浏览)\s*[^，,；;。！？!?\n]{0,24}主页/;
/** 主页的标志：粉丝 + 获赞（小红书「获赞与收藏」、抖音「获赞」）。搜索/列表卡片只有「粉丝指数」，没有获赞这一项。 */
const PROFILE_FANS = /粉丝/;
const PROFILE_LIKES = /获赞|喜欢/;

/** 搜索结果页：结果分类 tab（综合/用户/视频）、搜索框（清空+搜索）或「搜索结果」字样。 */
function isSearchPage(ts: readonly string[]): boolean {
  const j = ts.join(" ");
  return /搜索结果/.test(j) || (/综合/.test(j) && /用户/.test(j) && /视频/.test(j)) || (/清空/.test(j) && /搜索/.test(j));
}

/** 真的在账号主页上：看得到粉丝和获赞，且不是搜索结果页。 */
function isProfilePage(ts: readonly string[]): boolean {
  const j = ts.join(" ");
  return PROFILE_FANS.test(j) && PROFILE_LIKES.test(j) && !isSearchPage(ts);
}

/** 只收集明确要求打开或进入的引号目标，不把引号里的内容当成指令。 */
function entryNames(text: string): string[] {
  const names = new Set<string>();
  let previousEnd = 0;
  for (const m of text.matchAll(/“([^”]*)”|"([^"]*)"|「([^」]*)」/g)) {
    const prefix = text.slice(previousEnd, m.index);
    previousEnd = m.index + m[0].length;
    const navigation = prefix.match(OPEN_TARGET)?.[0];
    const clause = prefix.split(/[，,；;。！？!?：:\n]/).at(-1) ?? "";
    const name = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (name && navigation && !NEGATED_OPEN.test(clause)) names.add(name);
  }
  return [...names];
}

function isSwipeUp(s: TrailStep): boolean {
  return s.primitive === "act.swipe" && Number(s.args["y2"]) < Number(s.args["y1"]);
}

function isSwipeDown(s: TrailStep): boolean {
  return s.primitive === "act.swipe" && Number(s.args["y2"]) > Number(s.args["y1"]);
}

/** 两次画面上的文字完全一样。 */
function sameTexts(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = new Set(a);
  return sa.size === new Set(b).size && b.every((t) => sa.has(t));
}

/**
 * 第 i 步滑动之后，列表没有任何变化：整屏哈希可能因为头部动画、状态栏而变，
 * 但可见文字一条没动，就说明这一屏之外没有可数的条目。
 * （真机：小红书收藏页上下滑 14 次，整屏哈希次次变，文字一条没变，自报被驳回 5 次后步数耗尽。）
 */
function noMove(trail: readonly TrailStep[], i: number): boolean {
  const s = trail[i]!;
  if (!s.ok) return false;
  if (!s.screenChanged) return true;
  // 这一步没有带出之前没见过的条目，就是列表没动。按整屏文字或相邻两屏比都不行：
  // 页头展开、收起会让整屏文字在 34 条和 47 条之间来回变，容器也会随之变化（真机：收藏页下滑一次多出一条）。
  const items = s.itemsAfter ?? [];
  if (items.length >= 1) {
    const seen = new Set(trail.slice(0, i).flatMap((x) => x.itemsAfter ?? []));
    if (seen.size >= 1) return items.every((t) => seen.has(t));
  }
  const before = i > 0 ? trail[i - 1]!.textsAfter : [];
  return s.textsAfter.length >= 3 && before.length >= 3 && sameTexts(before, s.textsAfter);
}

// 对话背景可包含偏好和旧轨迹，不能从它们提取本轮动作限制。
function goalOnly(text: string): string {
  return text.split("\n背景和限制（不是额外授权）：", 1)[0]!.trim();
}

/** 只认单独打开应用的目标；要求进入指定页面、读取内容或继续操作仍走常规规划。 */
export function launchOnly(text: string): boolean {
  const [first, ...rest] = goalOnly(text).split(/[，,；;。！!\n]/).map(s => s.trim()).filter(Boolean);
  const opening = first?.match(/^(?:请|帮我|请帮我)?(只(?:需|要)?)?(?:打开|启动)\s*(?:手机(?:自带)?的)?(.+)$/);
  if (!opening || (!opening[1] && !rest.some(part => /^(?:只打开|只启动)$/.test(part)))) return false;
  const name = opening[2];
  if (!name || /的|进入|然后|之后|并|再|搜索|查看|读取|滑动|点击|首页|主页|页面|界面|入口|详情|设置页|评论区|私信|消息|收藏|发布|看一下|看看|切换|返回|播放|打开|跳转|执行|[：:]/.test(name)) return false;
  // 后续只能是停留说明或禁止操作，不能吞掉“打开后还要做”的正文。
  const stay = /^停(?:在|留在)(?:打开后|当前|原来)?的?(?:界面|页面|那里|这里|原处)(?:就行|即可)?$/;
  const nothingElse = /^不(?:要|用)?(?:做|进行)(?:任何)?(?:其他|其它)?操作(?:[（(][^）)]*[）)])?$/;
  const forbidden = /^(?:也)?不(?:要|用)?(?:滑动|搜索|点赞|(?:点击|点)(?:任何|其他|其它)?(?:按钮|选项|东西)?|(?:设置|新建)(?:任何)?(?:提醒|闹钟|计时器))$/;
  return rest.every(part => /^(?:只打开|只启动)$/.test(part) || stay.test(part) || nothingElse.test(part) || forbidden.test(part));
}

/** 明确指定推荐流浏览时长时，按目标前台的实际观察间隔验收。 */
export function feedDurationMs(text: string): number | undefined {
  const goal = goalOnly(text).replace(/「[^」]*」|“[^”]*”|"[^"]*"/g, "");
  const match = /(?:刷|浏览)\s*(?:推荐视频|推荐流)?\s*([1-9]\d*|[一两二三四五六七八九十])\s*(分钟|秒)(?:钟)?/.exec(goal);
  if (!match || !/推荐视频|推荐流/.test(goal)) return;
  const clause = goal.slice(0, match.index).split(/[，,。；;\n]/).at(-1)!;
  if (/不要|不用|禁止|不能|别|最多|如果|若|搜索|查找|避免/.test(clause)) return;
  const value = Number(match[1]) || "零一二三四五六七八九十".indexOf(match[1]!.replace("两", "二"));
  const ms = value * (match[2] === "分钟" ? 60_000 : 1000);
  return Number.isSafeInteger(ms) ? ms : undefined;
}

/** 仅限制明确的一次手势，不将搜索词、否定句或多个手势合并成一次。 */
export function singleSwipe(text: string): boolean {
  const goal = goalOnly(text).replace(/「[^」]*」|“[^”]*”|"[^"]*"/g, "");
  const gestures = [...goal.matchAll(/(?:[上下左右]滑动?|滑动|滑屏|划动|滚动)\s*([一两二三四五六七八九十\d]+)\s*(?:次|下)/g)];
  return gestures.length === 1 && /^[一1]$/.test(gestures[0]![1]!) &&
    !/(?:不要|不用|禁止|不能|别|每次|每隔|至少|最多|如果|若)[^，,。；;\n]*$/.test(goal.slice(0, gestures[0]!.index));
}

export function criteriaFor(text: string): CompletionCriteria {
  const taskText = goalOnly(text);
  const actions = taskText.replace(/「[^」]*」|“[^”]*”|"[^"]*"/g, "…");
  const kinds: TaskKind[] = [];
  const rules: string[] = [GENERAL];
  const checks: Array<(claim: string, ctx: ClaimContext) => string | null> = [];

  let previousEnd = 0;
  for (const match of taskText.matchAll(/“([^”]*)”|"([^"]*)"|「([^」]*)」/g)) {
    const clause = taskText.slice(previousEnd, match.index).split(/[，,。；;\n]/).at(-1)!;
    previousEnd = match.index + match[0].length;
    if (!/搜索框(?:里|中|内)?\s*(?:输入|键入)\s*$/.test(clause) || /不要|不用|禁止|不能|别|无需|避免|如果|若/.test(clause)) continue;
    const query = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!query) continue;
    rules.push("需要在搜索框实际输入指定文字，点击历史词不能代替输入。");
    checks.push((_claim, ctx) => ctx.trail.some(step => step.ok && step.primitive === "act.input" && step.args.text === query)
      ? null : "缺少指定搜索词的成功输入回执，请核对输入步骤。");
  }

  const ranked = rankedRequest(taskText);
  if (ranked) {
    rules.push(rankedRule(ranked));
    checks.push((claim) => checkRanked(ranked, claim));
  } else if (COUNT.test(actions)) {
    kinds.push("count");
    rules.push(
      "这是数量类任务：要数完整个列表，两头都要确认。先下滑回到列表顶部（再下滑条目不变；进入页面时列表不一定在顶部），再一直上滑到列表底部（再上滑条目不变，或出现“没有更多”之类的字样），把每一屏看到的条目合起来数，不要只数最后一屏",
      "回答的数字必须正好是任务问的那个量（问总数就答总数，不能拿某个分类或标签上的数字代替）",
    );
    checks.push((claim, ctx) => {
      if (!/\d/.test(claim)) return "数量类任务的回答里要写出数字";
      const reachedEnd = ctx.trail.some((s, i) => isSwipeUp(s) && noMove(ctx.trail, i)) || [...ctx.trail.flatMap((s) => s.textsAfter), ...ctx.textsNow].some((t) => LIST_END.test(t));
      if (!reachedEnd) return "还没有确认列表已经到底：先继续上滑，直到再上滑画面不变或出现“没有更多”，把各屏看到的条目合起来数完，再回答总数";
      // 真机：小红书设置页进入时就停在靠下的位置，模型只确认了底部，顶部三项从没看到过
      const reachedTop = ctx.trail.some((s, i) => isSwipeDown(s) && noMove(ctx.trail, i));
      if (!reachedTop) return "还没有确认列表顶部：进入页面时列表不一定在顶部，先下滑直到画面不变（回到顶部），把顶部的条目也算上，再回答总数";
      return null;
    });
  }

  else if (AMOUNT.test(actions)) {
    kinds.push("amount");
    rules.push("这是问数量的任务：页面上直接显示了这个数量就读出来；没有显示就数完整个列表（滑到底，把各屏条目合起来数）。回答的数字必须正好是任务问的那个量，不能拿某个分类或标签上的数字代替");
    checks.push((claim) => (/\d/.test(claim) ? null : "问数量的任务，回答里要写出数字"));
  }

  if (ADD.test(actions) && REMOVE.test(actions)) {
    kinds.push("add_then_remove");
    rules.push("这是先加购再删除的任务：必须先真的把商品加进购物车（看到购物车里有这件商品），再把它删掉并看到购物车为空。只看到购物车为空不算完成");
    checks.push((_claim, ctx) => {
      const added = ctx.trail.some((s) => s.ok && s.primitive === "act.tap" && s.label !== null && ADD_LABEL.test(s.label.trim()));
      return added ? null : "这次还没有成功执行过加入购物车的动作：先把商品加进购物车，确认购物车里有它，再删除";
    });
  }

  const names = entryNames(taskText);
  if (names.length > 0) {
    kinds.push("open_entry");
    rules.push(`要先真的进入任务点名的入口或页面（${names.map((n) => `“${n}”`).join("、")}），在那个页面上找信息；在别的页面上看到横幅、角标不算`);
    checks.push((_claim, ctx) => {
      const hit = (s: string | null) => s !== null && names.some((n) => s.includes(n) || n.split(/或|\/|、/).some((p) => p.trim() !== "" && s.includes(p.trim())));
      const entered = ctx.trail.some((s) => s.ok && s.screenChanged && hit(s.label));
      // 页面上已经是对的目标页面（标题就是入口名）也算进了：真机里页面标题已是“编辑资料”、项也都列出来了，却因为没点过入口被驳回两次
      const onPage = (ctx.topTexts ?? []).some((t) => hit(t.trim()) && t.trim().length <= 12);
      return entered || onPage ? null : `还没有进入${names.map((n) => `“${n}”`).join("或")}：先点进去，在那个页面上找信息`;
    });
  }

  // 真机 dy.profile：在搜索页的用户卡片上读到「粉丝指数」就报完成，从未点进账号主页。
  const profile = actions.split(/[，,；;。！？!?\n]/).some(clause =>
    PROFILE_NAV.test(clause) && !NEGATED_OPEN.test(clause) && !/(?:不要|不用|不必|不需|不进|禁止|避免|无须|无需|别进|勿进)/.test(clause));
  if (profile) {
    kinds.push("open_profile");
    rules.push("核实原任务明确要求进入的账号主页时，搜索或列表卡片不足以证明已进入。只报告任务所需的信息。");
    checks.push((_claim, ctx) => {
      const onProfile = isProfilePage(ctx.textsNow);
      const entered = ctx.trail.some((s) => s.ok && s.screenChanged && isProfilePage(s.textsAfter));
      return onProfile || entered ? null : "还没有进入账号主页的证据。仅当原任务明确要求且允许时才进入，否则报告未核实的部分。";
    });
  }

  return {
    kinds,
    rules,
    rememberScreens: kinds.includes("count"),
    check(claim, ctx) {
      for (const c of checks) {
        const problem = c(claim, ctx);
        if (problem) return problem;
      }
      return null;
    },
  };
}
