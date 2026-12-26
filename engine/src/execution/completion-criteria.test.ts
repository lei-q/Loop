import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { criteriaFor, feedDurationMs, launchOnly, singleSwipe, type TrailStep } from "./completion-criteria.ts";

test("仅打开与单次滑动只由目标决定，不能吞掉后续操作或引用内容", () => {
  assert.ok(launchOnly("只打开抖音，停在打开后的界面，不做其他操作。"));
  assert.ok(launchOnly("只打开手机自带的时钟，不设置闹钟，也不要点其他按钮。"));
  assert.ok(launchOnly("打开手机的系统设置，只打开，不点任何选项。"));
  assert.equal(launchOnly("打开手机的系统设置，只打开，随后读取电量。"), false);
  assert.ok(launchOnly("只打开小红书，停在当前页面\n背景和限制（不是额外授权）：上次打开后回到首页"));
  for (const goal of ["打开设置", "只打开抖音的设置", "只打开抖音，进入我的主页", "只打开抖音并搜索猫咪", "只打开时钟，不设置闹钟但要查看时间"]) assert.equal(launchOnly(goal), false, goal);
  assert.ok(singleSwipe("在当前软件向上滑动一次，看看下方还有什么设置项"));
  assert.ok(singleSwipe("上滑 1 次，只读当前页"));
  for (const goal of ["不要滑动一次", "搜索「上滑一次」", "上滑两次", "上滑一次再下滑一次", "读设置\n背景和限制（不是额外授权）：上滑一次"]) assert.equal(singleSwipe(goal), false, goal);
});

test("限时浏览只取明确目标，排除引用、禁令、背景及普通搜索", () => {
  assert.equal(feedDurationMs("在抖音刷两分钟推荐视频，最后总结"), 120000);
  assert.equal(feedDurationMs("浏览推荐流 30 秒"), 30000);
  for (const goal of ["搜索「刷两分钟推荐视频」", "不要刷两分钟推荐视频", "浏览30秒的电影解说", "搜索推荐视频", "查看首页\n背景和限制（不是额外授权）：刷两分钟推荐视频"]) {
    assert.equal(feedDurationMs(goal), undefined, goal);
  }
});

test("只从本次明确目标生成验收，背景、禁令和评论原文不能产生导航动作", () => {
  const goal = "在评论和@列表核对前5条评论有没有我的回复";
  for (const part of ["不进别人主页", "不要点开对方主页", "不查看个人主页", "不进入别人主页", "查看评论里有没有“进我主页”这句话",
    "\n背景和限制（不是额外授权）：养号时不进直播间和他人主页。此前打开「消息」查看一共有几条。"]) {
    assert.deepEqual(criteriaFor(goal + "。" + part).kinds, [], part);
  }
  assert.deepEqual(criteriaFor("不用进入别人主页，但进入我的主页").kinds, ["open_profile"]);
});

const tap = (label: string | null, extra: Partial<TrailStep> = {}): TrailStep => ({ primitive: "act.tap", args: {}, label, ok: true, screenChanged: true, textsAfter: [], ...extra });
const swipeDown = (changed: boolean): TrailStep => ({ primitive: "act.swipe", args: { x1: 360, y1: 403, x2: 360, y2: 1209 }, label: null, ok: true, screenChanged: changed, textsAfter: [] });
const swipeUp = (changed: boolean, textsAfter: string[] = []): TrailStep => ({ primitive: "act.swipe", args: { x1: 360, y1: 1209, x2: 360, y2: 403 }, label: null, ok: true, screenChanged: changed, textsAfter });

test("明确要求键入搜索词时，点击同名历史词或输入失败不能代替输入回执", () => {
  const goal = "打开抖音，在搜索框输入「狗狗」并搜索，最后让手机停在「狗狗」的搜索结果页";
  const check = criteriaFor(goal).check;
  const textsNow = ["狗狗", "综合", "视频", "用户"];
  const input = tap(null, { primitive: "act.input", args: { text: "狗狗" } });
  for (const step of [tap("狗狗"), { ...input, ok: false }, { ...input, args: { text: "猫咪" } }]) {
    assert.match(check("已到达", { trail: [step], textsNow })!, /输入/);
  }
  assert.equal(check("已到达", { trail: [input, tap("搜索")], textsNow }), null);
  for (const other of ["搜索「狗狗」", "不要在搜索框输入「狗狗」", "阅读“在搜索框输入「狗狗」”这句话", "打开首页\n背景和限制（不是额外授权）：在搜索框输入「狗狗」"]) {
    assert.equal(criteriaFor(other).check("已到达", { trail: [], textsNow }), null, other);
  }
});

describe("按任务定完成标准（真机：6 次假成功）", () => {
  test("数量类：没确认列表到底就报数，驳回（收货地址只数了最后一屏）", () => {
    const c = criteriaFor("查看我的收货地址列表里一共有几个地址");
    assert.deepEqual(c.kinds, ["count"]);
    assert.ok(c.rules.some((r) => r.includes("列表底部")));
    assert.match(c.check("一共 10 个地址", { trail: [tap("我的"), swipeUp(true)], textsNow: [] })!, /到底/);
    // 再上滑画面不变，说明到底了；但顶部也要确认（小红书设置页进入时就停在靠下的位置）
    assert.match(c.check("一共 32 个地址", { trail: [tap("我的"), swipeUp(true), swipeUp(false)], textsNow: [] })!, /顶部/);
    assert.equal(c.check("一共 32 个地址", { trail: [tap("我的"), swipeDown(false), swipeUp(true), swipeUp(false)], textsNow: [] }), null);
    // 或者页面上出现“没有更多”
    assert.equal(c.check("共 3 张", { trail: [tap("红包卡券"), swipeDown(false)], textsNow: ["没有更多了"] }), null);
    assert.match(c.check("有很多", { trail: [swipeUp(false)], textsNow: [] })!, /数字/);
  });

  test("整屏哈希变了、文字一条没变：算列表没动（真机：收藏页滑动 14 次全被驳回）", () => {
    const c = criteriaFor("在小红书我页面的收藏里，查看一共有几个专辑");
    const page = ["笔记", "评论", "收藏", "赞过", "创建新专辑", "读书清单", "周末去哪", "测试专辑二"];
    // 上下滑的 screenChanged 都是 true（头部动画），但可见文字始终是这一屏：没有可数的屏外条目
    const stay = (changed: boolean): TrailStep => ({ primitive: "act.swipe", args: { x1: 720, y1: 1920, x2: 720, y2: 640 }, label: null, ok: true, screenChanged: changed, textsAfter: page });
    const down = (changed: boolean): TrailStep => ({ primitive: "act.swipe", args: { x1: 720, y1: 640, x2: 720, y2: 1920 }, label: null, ok: true, screenChanged: changed, textsAfter: page });
    assert.equal(c.check("一共 3 个专辑", { trail: [tap("我"), stay(true), stay(true), down(true)], textsNow: page }), null);

    // 对照：滑动确实带出了新条目，就仍要确认两端
    const grew = (texts: string[]): TrailStep => ({ primitive: "act.swipe", args: { x1: 720, y1: 1920, x2: 720, y2: 640 }, label: null, ok: true, screenChanged: true, textsAfter: texts });
    const four = ["专辑一", "专辑二", "专辑三", "专辑四"];
    assert.match(c.check("一共 3 个专辑", { trail: [tap("我"), grew(["专辑一", "专辑二", "专辑三"]), grew(four)], textsNow: four })!, /到底/);
    assert.match(c.check("一共 4 个专辑", { trail: [tap("我"), grew(["专辑一", "专辑二", "专辑三"]), grew(four), grew(four)], textsNow: four })!, /顶部/);

    // 页头展开、收起：整屏文字变了，条目没变，也算列表没动（真机：下滑展页头 47 条、上滑收页头 34 条）
    const head = (texts: string[], items: string[]): TrailStep => ({ primitive: "act.swipe", args: { x1: 720, y1: 1920, x2: 720, y2: 640 }, label: null, ok: true, screenChanged: true, textsAfter: texts, itemsAfter: items });
    const headDown = (texts: string[], items: string[]): TrailStep => ({ ...head(texts, items), args: { x1: 720, y1: 640, x2: 720, y2: 1920 } });
    const collapsed = ["专辑 3", "创建新专辑", "读书清单", "周末去哪", "测试专辑二"];
    const expanded = ["粉丝 12", "关注 34", "获赞与收藏 56", ...collapsed];
    const items = ["创建新专辑", "读书清单", "周末去哪", "测试专辑二"];
    assert.equal(c.check("一共 3 个专辑", { trail: [tap("我"), head(collapsed, items), head(collapsed, items), headDown(expanded, items)], textsNow: expanded }), null);
  });

  test("先加购再删除：没执行过加购就报“购物车为空”，驳回（加购任务的假成功）", () => {
    const c = criteriaFor("在美团外卖首页第一家店里，把任意一件商品加入购物车，然后从购物车里删除它，确认购物车为空");
    assert.ok(c.kinds.includes("add_then_remove"));
    assert.match(c.check("购物车为空", { trail: [tap("外卖"), tap("购物车")], textsNow: ["您还没有加购商品哦~"] })!, /加入购物车/);
    assert.equal(c.check("已加购后删除，购物车为空", { trail: [tap("外卖"), tap("+"), tap("-"), tap("购物车")], textsNow: [] }), null);
    // 加购点了但没成功，不算
    assert.match(c.check("购物车为空", { trail: [tap("加入购物车", { ok: false })], textsNow: [] })!, /加入购物车/);
  });

  test("打开点名的入口：没进去就拿首页横幅交差，驳回（神券任务的假成功）", () => {
    const c = criteriaFor("打开美团外卖首页的“神券”或红包入口，说出页面上第一张券的金额，不要领取");
    assert.ok(c.kinds.includes("open_entry"));
    assert.match(c.check("第一张券 13 元", { trail: [tap("外卖")], textsNow: ["你有一张13元神券未使用"] })!, /神券/);
    assert.equal(c.check("第一张券 13 元", { trail: [tap("外卖"), tap("底部导航的神券")], textsNow: [] }), null);
    // 点了但画面没变（没进去），不算
    assert.match(c.check("13 元", { trail: [tap("神券", { screenChanged: false })], textsNow: [] })!, /神券/);
    // “电影/演出”这类写法，点到其中一个词就算
    assert.equal(criteriaFor("进入“电影/演出”频道，说出第一部电影").check("x", { trail: [tap("电影演出")], textsNow: [] }), null);
  });

  test("笔记内容不是页面入口：不打开相册不能触发入口核验（真机 task-1796815521653）", () => {
    const c = criteriaFor("在小红书发一篇笔记：用“文字配图”生成图片，图片上的文字写“今天也要好好吃饭”；标题写“今日份碎碎念”；正文写“周末在家做了一顿简单的早餐，记录一下。”。只准备并停在发布编辑页；不要点发布、发笔记或存草稿，不打开相册，不处理验证码。保留页面上实际显示的配图、标题、正文、话题和地点供核对。");
    assert.deepEqual(c.kinds, []);
    assert.equal(c.check("已准备齐全并停在发布编辑页", { trail: [], textsNow: ["今日份碎碎念", "发笔记"] }), null);
  });

  test("只提取导航动作的对象，不把后续要填的文字认作入口", () => {
    const c = criteriaFor('进入「编辑资料」，把简介写成“打开新世界”；不要打开“相册”');
    assert.deepEqual(c.kinds, ["open_entry"]);
    assert.match(c.check("好了", { trail: [tap("打开新世界"), tap("相册")], textsNow: [] })!, /还没有进入“编辑资料”/);
    assert.equal(c.check("好了", { trail: [], textsNow: [], topTexts: ["编辑资料"] }), null);
    assert.deepEqual(criteriaFor('不要打开“相册”；正文写“进入新世界”').kinds, []);
  });

  test("读数量（页面上直接显示）：只要求有数字，不要求滑到底（离线回放：月售、银行卡数量会被误驳）", () => {
    const c = criteriaFor("查看美团钱包或支付设置页面里显示的已绑定银行卡数量，只看不改");
    assert.deepEqual(c.kinds, ["amount"]);
    assert.equal(c.check("银行卡 3 张", { trail: [tap("钱包")], textsNow: [] }), null);
    assert.match(c.check("有银行卡", { trail: [], textsNow: [] })!, /数字/);
  });

  test("普通查看类：只有通用标准，不额外核对", () => {
    const c = criteriaFor("查看美团设置里“关于美团”显示的版本号");
    assert.deepEqual(c.kinds, []);
    assert.equal(c.check("V12.70.402", { trail: [], textsNow: [] }), null);
    assert.equal(c.rules.length, 1);
  });
});

describe("打开账号主页：没进主页、只在搜索页读粉丝数不算完成（真机 dy.profile 假成功）", () => {
  // 第一轮 dy.profile 影子终屏：仍是搜索结果页（搜索框 + 结果分类），从未进入账号主页。
  const searchPage = ["返回", "人民日报", "清空", "搜索", "综合", "用户", "视频", "商品", "店铺", "直播", "单双列切换图标", "关注按钮", "继续追问"];
  // 对照原执行器成功终屏：账号主页（名字 + 获赞 / 关注 / 粉丝 三项 + 简介 + 发私信）。
  const profilePage = ["人民日报", "人民日报官方账号", "196.1亿", "获赞", "35", "关注", "2.0亿", "粉丝", "参与、沟通、记录时代。", "发私信"];
  const task = "在抖音搜「人民日报」，打开第一个账号的主页，告诉我它的粉丝数";

  test("识别为主页类任务", () => {
    assert.ok(criteriaFor(task).kinds.includes("open_profile"));
  });

  test("只在搜索页读到「粉丝指数」就报完成：驳回", () => {
    const c = criteriaFor(task);
    const trail = [tap("搜索"), tap("人民日报", { textsAfter: searchPage })];
    assert.match(c.check("搜索结果的用户卡片显示粉丝指数：2.0亿", { trail, textsNow: searchPage })!, /主页/);
  });

  test("真的进了主页（看到粉丝、获赞）：通过", () => {
    const c = criteriaFor(task);
    const trail = [tap("搜索"), tap("人民日报", { textsAfter: profilePage })];
    assert.equal(c.check("粉丝 2.0亿", { trail, textsNow: profilePage }), null);
  });

  test("进主页读作品（dy.works）同样要求真的进入", () => {
    const c = criteriaFor("在抖音搜「人民日报」，进第一个账号的主页，把它主页上最前面 3 个作品的标题或文案读给我");
    assert.ok(c.kinds.includes("open_profile"));
    assert.match(c.check("作品一、作品二、作品三", { trail: [tap("人民日报", { textsAfter: searchPage })], textsNow: searchPage })!, /主页/);
  });

  test("停在搜索结果页 / 整理列表 / 在首页办事：不触发主页核验", () => {
    assert.deepEqual(criteriaFor("打开抖音，在搜索框输入「狗狗」并搜索，最后让手机停在「狗狗」的搜索结果页，不要点开任何视频").kinds, []);
    assert.deepEqual(criteriaFor("打开抖音搜「猫咪」，把靠前 5 个视频的标题、作者、点赞数整理给我").kinds, []);
    assert.ok(!criteriaFor("在美团外卖首页第一家店里，把任意一件商品加入购物车，然后从购物车里删除它，确认购物车为空").kinds.includes("open_profile"));
  });
});
