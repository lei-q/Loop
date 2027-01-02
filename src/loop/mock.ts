/**
 * Dev-only: lets the UI run in a plain browser (`pnpm dev`, open /?mock) with sample data, for
 * layout checks. Never loaded inside the app.
 */
import type { CapView, PhoneEngineSettingsView, ProviderInput, RouteCfg, SettingsView, SmaEnvState, SmaPick } from "./api";
import platforms from "./platforms.json";
const replyIcon = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='64' height='64' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='12' fill='%233b82f6'/%3E%3Cpath d='M18 20h28v24H18z' fill='white'/%3E%3C/svg%3E";
import registry from "../../sma-mcp/plugin/sma_script_specs.json";
const sharedSpecs = registry.filter(s => s.kind !== "manual");

const now = Date.now();
const H = 3_600_000;
const day0 = new Date(); day0.setHours(0, 0, 0, 0);
const at = (h: number, m = 0) => day0.getTime() + h * H + m * 60_000;

const accounts = [
  { id: "a2", handle: "@小鹿的厨房", platform: "xhs", phoneId: "B", personaId: "p2", personaName: "小鹿", topic: "周末早午餐", status: "hot", statusNote: "「周末早午餐」互动是平时的 4.2 倍 · 接管中", followers: 86400, followersAt: now - 2 * H, delta: 1204, weekDelta: 6590, previousWeekDelta: 4800, trend: [80100, 81000, 82300, 83000, 84100, 85200, 86400], needsYou: 3, replyTrust: "sample" },
  { id: "shuyu", handle: "@树语", platform: "xhs", phoneId: "A", personaId: "p1", personaName: "树语", topic: "", status: "ok", statusNote: "", followers: 9, followersAt: now - 3 * H, delta: 1, trend: [8, 8, 8, 8, 8, 8, 9], needsYou: 0, replyTrust: "confirm" },
  { id: "a3", handle: "@猫与书房", platform: "xhs", phoneId: "C", personaId: "p3", personaName: "猫与书房", topic: "", status: "bad", statusNote: "登录失效", followers: 9820, followersAt: now - 20 * H, delta: -12, trend: [9900, 9880, 9860, 9850, 9840, 9832, 9820], needsYou: 1, replyTrust: "auto" },
  { id: "a4", handle: "@小鹿厨房日常", platform: "douyin", phoneId: "B", personaId: "p2", personaName: "小鹿", topic: "周末早午餐", status: "new", statusNote: "", followers: 312, followersAt: now - 5 * H, delta: 18, trend: [200, 230, 250, 270, 290, 300, 312], needsYou: 0, replyTrust: "confirm" },
];
const testHealth = new Map<string, {paused:boolean;apps:Set<string>}>();
const phones = [
  { id: "A", name: "树语", region: "cn", serial: "172.25.58.1:5555", city: "上海", exitIp: "101.88.x.x", timezone: "Asia/Shanghai", quietFrom: "00:30", quietTo: "07:00", persona: "树语", accounts: ["@树语"], running: "养号", next: "读数据", needsYou: 0, model: "PFTM20" },
  { id: "B", name: "小鹿", region: "cn", serial: new URLSearchParams(location.search).get("phone") ?? "172.25.58.4:5555", city: "杭州", exitIp: null, timezone: "Asia/Shanghai", quietFrom: "00:30", quietTo: "07:00", persona: "小鹿", accounts: ["@小鹿的厨房", "@小鹿厨房日常"], running: "回评论", next: "发布", needsYou: 2, model: "23113RKC6C" },
  { id: "C", name: "猫与书房", region: "gl", serial: "x:3", cloud: new URLSearchParams(location.search).get("cloud"), city: "洛杉矶", exitIp: null, timezone: "America/Los_Angeles", quietFrom: "23:00", quietTo: "07:00", persona: "猫与书房", accounts: ["@猫与书房"], running: null, next: "晨检", needsYou: 1, model: "vmaos 云手机" },
];
const runs = [
  { id: "r1", skillId: "xhs.morning_check", accountId: "shuyu", handle: "@树语", phoneId: "A", status: "done", priority: 30, plannedAt: at(7, 20), startedAt: at(7, 22), endedAt: at(7, 23), error: null, costCny: 0, steps: 11 },
  { id: "r2", skillId: "xhs.read_stats", accountId: "shuyu", handle: "@树语", phoneId: "A", status: "done", priority: 30, plannedAt: at(7, 30), startedAt: at(7, 31), endedAt: at(7, 33), error: null, costCny: 0.002, steps: 45 },
  { id: "r3", skillId: "xhs.reply_comments", accountId: "a2", handle: "@小鹿的厨房", phoneId: "B", status: "done", priority: 20, plannedAt: at(9), startedAt: at(9, 2), endedAt: at(9, 14), error: null, costCny: 0.01, steps: 80 },
  { id: "r4", skillId: "xhs.publish", accountId: "a2", handle: "@小鹿的厨房", phoneId: "B", status: "done", priority: 10, plannedAt: at(11), startedAt: at(11), endedAt: at(11, 2), error: null, costCny: 0, steps: 37 },
  { id: "r5", skillId: "xhs.warmup", accountId: "shuyu", handle: "@树语", phoneId: "A", status: "done", priority: 40, plannedAt: at(14), startedAt: at(14), endedAt: at(14, 15), error: null, costCny: 0, steps: 120 },
  { id: "r6", skillId: "xhs.reply_comments", accountId: "a3", handle: "@猫与书房", phoneId: "C", status: "failed", priority: 20, plannedAt: at(10), startedAt: at(10, 1), endedAt: at(10, 2), error: "需要重新登录", costCny: 0, steps: 6 },
  { id: "u1", skillId: "xhs.warmup", accountId: "shuyu", handle: "@树语", phoneId: "A", status: "running", priority: 40, plannedAt: now-600000, startedAt: now-300000, endedAt: null, error: null, costCny: 0, steps: 37 },
  { id: "r7", skillId: "xhs.read_stats", accountId: "a2", handle: "@小鹿的厨房", phoneId: "B", status: "queued", priority: 30, plannedAt: at(19, 30), startedAt: null, endedAt: null, error: null, costCny: 0, steps: 0 },
];
const today = {
  sentence: "4 个号，2 个照常。@小鹿的厨房 正在爆，Loop 已接管评论区。4 件事需要你，其余都处理好了：回了 41 条评论，发了 1 篇，粉丝 +1,211。",
  asks: [
    { id: "k1", kind: "login", accountId: "a3", handle: "@猫与书房", phoneId: "C", title: "小红书需要重新登录", body: "登录状态失效，请接管手机登录后交还给 Loop", payload: { shot: "/mock/runs/r/ask-k1.png", shotAt: now - H }, createdAt: now - H },
    { id: "k2", kind: "decide", accountId: "a2", handle: "@小鹿的厨房", phoneId: "B", title: "「阿杰」的评论需要你看一下", body: "这个锅在哪买的？多少钱（询价）", payload: {}, createdAt: now - 2 * H },
  ],
  drafts: [
    { id: "d1", kind: "reply", accountId: "a2", handle: "@小鹿的厨房", phoneId: "B", context: { reviewReason:"未匹配已设置的问答", comment: { user: "阿花", text: "看饿了！求酱汁配方", note:"评论了你的笔记", postTitle:"周末野餐的三明治", time:"4分钟前" } }, text: "下周就出酱汁教程～先收藏不迷路", createdAt: now - 30 * 60_000 },
    { id: "d3", kind: "caption", accountId: "a2", handle: "@小鹿的厨房", phoneId: "B", context: { content_id: "c1" }, text: "周末野餐的三明治", createdAt: now - H },
    { id: "d2", kind: "reply", accountId: "shuyu", handle: "@树语", phoneId: "A", context: { comment: { user: "小王", text: "盘子好好看" } }, text: "谢谢喜欢，是在一家小店淘的～", createdAt: now - 20 * 60_000 },
  ],
  accounts,
  recent: runs.filter((r) => r.status === "done").reverse(),
  updatedAt: now,
};
const samplePost = { id: "c1", accountId: "a2", kind: "image", title: "周末野餐的三明治", body: "早上起来做了三种三明治……\n#周末 #野餐", media: ["/a.jpg", "/b.jpg"], status: "draft", plannedAt: null as number | null, brief: "周末野餐" };
const sampleReview = today.drafts.find(x=>x.id==="d3")!;
const learned:Record<string,{id:string;kind:string;source:string;text:string;createdAt:number}[]>={};
const removedMemory=new Set<string>();
const docs = new Map<string,import("./api").BusinessReference>();
const originals = new Map<string,string>();
let memoryPolicy={preferences:true,experiments:true};
let diagnosticGrant:Record<string,unknown>|null=null;
const diagnosticHistory:{at:number;note:string}[]=[];
const personal: import("./api").Mem[] = [
  ["user","fact","负责餐饮品牌的内容运营，主要关注家常烹饪和轻食。"],
  ["user","preference","汇报时先说结论，数据尽量用表格展示。"],
  ["user","preference","每周五下午整理本周的内容表现。"],
  ["user","preference","对外发布前务必先发草稿给我。"],
  ["loop","lesson","整理读者问题时，先按食材、做法和用时归类。"],
  ["app","lesson","进入创作中心后，先核对当前登录账号。"],
  ["user","preference","周报时，默认用列表展示"],
].map(([scope,kind,text],i)=>({
  id:"sample-memory-"+i,scope:scope as import("./api").Mem["scope"],kind,text,source:i<4?"you":"loop",
  status:i===6?"pending":"active",subject:i===5?"小红书":null,accountId:null,validUntil:null,usedAt:null,
  createdAt:now-(i+1)*H,updatedAt:now-(i+1)*H,hits:i===6?0:i,meta:i===6?{via:"observation",decisions:3}:{},
}));
const corrected = new Map<string,string>();
const research:Record<string,import("./evolution").ResearchEntry[]>={
  a2:[{ id:"finding1", topic:"finding1", at:now-H, observedAt:now-2*H, reviewAt:now+7*24*H,
    question:"哪些早餐适合第一次下厨的人？", finding:"有读者问没有黄油能否替换，可能需要更灵活的食材选择。",
    scope:"本账号的快手早餐", counter:"目前仅有一条相关反馈，无法推断普遍需求。",next:"下一篇附可替代的食材，并观察后续提问。",
    sources:["早餐笔记评论"], origin:"background", status:"hypothesis" }],
};
const experiments:Record<string,import("./evolution").Decision[]>={};
const personas: Record<string, {voice:string;rules:string[];bio?:string}> = {
  p2: {voice:"记录孩子和生活的日常，语气温柔随和", rules:["不露脸"]},
};
function setAccountGoal(id: string, goal: string) {
  const account = accounts.find(x => x.id === id);
  if (!account) throw "账号不存在";
  Object.assign(account, {goal: goal.trim()});
}
function personaFor(id:string) {
  const a = accounts.find(x => x.id === id);
  if (!a) return null;
  return {id:a.personaId, name:a.personaName, goal:("goal" in a ? a.goal : "") ?? "", ...(personas[a.personaId] ?? {voice:"", rules:[]})};
}
const detail = (id: string) => ({
  account: accounts.find((a) => a.id === id) ?? null,
  jobs: [
    { id: "j1", agreeStreak: 17, promoteAfter: 30, skillId: "xhs.reply_comments", schedule: "every 2h jitter 15m", priority: 20, trust: id === "a2" ? "sample" : "confirm", enabled: true, nextAt: now + H, runs30d: 41, ok30d: 40, lastAt: now - H, params: {} },
    { id: "j2", skillId: "xhs.read_stats", schedule: "at 07:30,19:30 jitter 10m", priority: 30, trust: "auto", enabled: true, nextAt: at(19, 30), runs30d: 30, ok30d: 30, lastAt: now - 3 * H, params: {} },
    { id: "j3", skillId: "xhs.warmup", schedule: "at 12:00,18:00 jitter 30m", priority: 40, trust: "confirm", enabled: true, nextAt: at(14) + 86400000, runs30d: 12, ok30d: 12, lastAt: at(14, 15), params: {} },
  ],
  runs: runs.filter((r) => r.accountId === id).map(r=>({...r,methods:r.startedAt?"auto,vision":null})),
  memories: [
    ...(learned[id]??[]),
    ...(id === "a2" ? [{ id: "m1", kind: "rule", source: "you", text: "不聊价格和购买", createdAt: now - 86400000 },
    { id: "m2", kind: "lesson", source: "you", text: "回复不像这个人：她说话更平实，少用感叹和表情", createdAt: now - H }] : []),
  ].filter(m=>!removedMemory.has(m.id)).map(m=>({...m,text:corrected.get(m.id)??m.text})),
  persona: personaFor(id),
  snapshot: id==="a2"?{at:now-600000,followers:86400,posts:[
    {title:"周末早午餐",likes:820,saves:1490,comments:96},
    {title:"一人食便当",likes:285,saves:260,comments:28},
    {title:"冰箱里的常备酱汁",likes:320,saves:240,comments:16},
    {title:"三分钟香蕉松饼",likes:310,saves:200,comments:34}
  ]}:{ at: now - 3 * H, followers: accounts.find(x=>x.id===id)?.followers??null, posts: [
    { title: "去吹海风看云海，把周末交给大好河山", likes: 12, saves: 3, comments: 2 }, { title: "谁家小孩这么玩？？", likes: 2, saves: 0, comments: 0 },
    { title: "看看大山里的夏天", likes: 1, saves: 1, comments: 0 }, { title: "几个小朋友在商场玩捉迷藏", likes: 3, saves: 0, comments: 1 } ] },
  vsUsual: id==="a2"?[
    {title:"周末早午餐",engagement:2406,ratio:4.2},
    {title:"一人食便当",engagement:573,ratio:1},
    {title:"冰箱里的常备酱汁",engagement:576,ratio:1},
    {title:"三分钟香蕉松饼",engagement:544,ratio:0.9}
  ]:[{ title: "", engagement: 17, ratio: 6.8 }, { title: "", engagement: 2, ratio: 0.8 }, { title: "", engagement: 2, ratio: 0.8 }, { title: "", engagement: 4, ratio: 1.6 }],
  contents: id === "a2" ? [samplePost] : [],
});
const ns = { usedAi: false, aiModel: null, aiMs: 0, aiCalls: 0, costCny: 0, confidence: null };
const trace = [
  { ...ns, seq: 1, stepPath: "steps[0]", intent: "", method: "auto", action: '{"type":"launch","package":"com.xingin.xhs"}', result: "ok", reason: "", screenshot: null, ms: 517, summary: "按脚本打开 App（com.xingin.xhs）" },
  { ...ns, seq: 2, stepPath: "steps[1]", intent: "小红书首页或登录页", method: "auto", action: "{}", result: "ok", reason: 'matched {"desc":"首页"}', screenshot: null, ms: 3429, summary: '按脚本处理「小红书首页或登录页」：matched {"desc":"首页"}' },
  { ...ns, seq: 3, stepPath: "steps[4]", intent: "底部导航最右边的「我」", method: "vision", action: '{"image":false,"x":980,"y":2300}', result: "ok", reason: "看屏幕（界面结构）：编号 60 是「我」（置信度 1.00）", screenshot: null, ms: 3300,
    usedAi: true, aiModel: "uhub-optic-plus", aiMs: 2980, aiCalls: 1, costCny: 0.0042, confidence: 1, summary: "按选择器没找到「底部导航最右边的「我」」，交给模型（uhub-optic-plus）读界面结构找到了（980, 2300）：看屏幕（界面结构）：编号 60 是「我」（置信度 1.00）",
    patch: { id: "sp1", status: "pending", selector: 'text "我的"' } },
  { ...ns, seq: 31, stepPath: "steps[5].recover", intent: "", method: "auto", action: '{"type":"recover","how":"popup","button":"允许"}', result: "ok", reason: "自愈：系统弹窗（com.google.android.permissioncontroller），点了「允许」", screenshot: "/mock/runs/r1/0004.png", ms: 820, summary: "自愈：系统弹窗（com.google.android.permissioncontroller），点了「允许」" },
  { ...ns, seq: 4, stepPath: "steps[7].do#0[3]", intent: "", method: "ai", action: '{"cap":"reply"}', result: "ok", reason: "reply：是呀，附近的小风景也挺治愈～", screenshot: null, ms: 8979,
    usedAi: true, aiModel: "uhub-muse-lite", aiMs: 8700, aiCalls: 1, costCny: 0.0011, summary: "模型（uhub-muse-lite）写回复：reply：是呀，附近的小风景也挺治愈～" },
  { ...ns, seq: 5, stepPath: "steps[7].do#0[6]", intent: "回复框右边的「发送」", method: "auto", action: "{}", result: "skip", reason: "等你确认", screenshot: null, ms: 0, summary: "跳过：等你确认" },
];
const usage = { today: { calls: 6, tokensIn: 4200, tokensOut: 800, costCny: 0.0123 }, month: { calls: 40, tokensIn: 30000, tokensOut: 6000, costCny: 0.21 }, agentRunning: true, envPath: "/…/echo-hand/.env",
  routes: { locate: { provider: "myco", model: "uhub-optic-plus", price: { input: 1.5, output: 7.5 }, configured: true }, reply: { provider: "myco", model: "uhub-muse-lite", price: { input: 0, output: 0 }, configured: true }, caption: { provider: "anthropic", model: "claude-sonnet-5-5", price: { input: 22, output: 108 }, configured: false }, phone: { provider: "myco", model: "uhub-optic-plus", price: { input: 1, output: 4 }, configured: true }, chat: { provider: "loop", model: "claude-sonnet-5-5", price: { input: 12.96, output: 64.8 }, configured: false } } };

// 设置 / adb. `?mock&adb=missing` (download runs) or `adb=fail` (download fails → manual steps).
const catalog: SettingsView["catalog"] = [
  { id: "loop", name: "Loop 官方", baseUrl: "https://api.callfansai.com/v1", protocol: "openai", json: "object", modelsUrl: "https://api.callfansai.com/models", keyUrl: "https://api.callfansai.com", note: "一个 Key 用 Claude、GPT、Gemini、DeepSeek、GLM 等，价格自动填好" },
  { id: "anthropic", name: "Claude", baseUrl: "https://api.anthropic.com/v1", protocol: "anthropic", json: "object", modelsUrl: "", keyUrl: "https://console.anthropic.com/settings/keys", note: "Anthropic 官方" },
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", protocol: "openai", json: "schema", modelsUrl: "", keyUrl: "", note: "支持 json_schema" },
  { id: "qwen", name: "通义千问", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", protocol: "openai", json: "object", modelsUrl: "", keyUrl: "", note: "" },
];
const settingsView: SettingsView = {
  path: "/Users/you/.loop/settings.json", catalog,
  webResearch: true, locateOverride: true,
  providers: { loop: { name: "Loop 官方", baseUrl: "https://api.callfansai.com/v1", builtin: "loop", auth: "", keySet: false, keyHint: "" },
    myco: { name: "myco", baseUrl: "https://relay.example.com/v1", builtin: "", auth: "", keySet: true, keyHint: "sk-…x9f" } },
  caps: [
    { id: "chat", label: "对话与规划", hint: "在「对话」里回答你、帮你交代事情", vision: false, configured: false, route: { provider: "loop", model: "claude-sonnet-5-5", protocol: "anthropic", json: "object", price: { input: 12.96, cachedInput: 0.648, output: 64.8 } } },
    { id: "phone", label: "手机操作", hint: "在手机上看界面、做操作，完成交代的任务", vision: false, configured: true, route: { provider: "myco", model: "uhub-optic-plus", protocol: "openai", json: "none", price: { input: 1, cachedInput: 0.1, output: 4 } } },
    { id: "reply", label: "写回复", hint: "回评论、判断哪些评论要你来回", vision: false, configured: true, route: { provider: "myco", model: "uhub-muse-lite", protocol: "openai", json: "none", price: { input: 0.5, cachedInput: 0.5, output: 2 } } },
    { id: "caption", label: "写文案", hint: "发布笔记的标题和正文", vision: false, configured: false, route: { provider: "loop", model: "claude-sonnet-5-5", protocol: "anthropic", json: "object", price: { input: 12.96, cachedInput: 0.648, output: 64.8 } } },
    { id: "computer", label: "电脑任务", hint: "让 Codex 在限定的电脑工作区里处理文件、脚本和资料", vision: false, configured: true, route: { provider: "loop", model: "gpt-6-astra", protocol: "openai", json: "none", price: { input: 0, cachedInput: 0, output: 0 } } },
    { id: "locate", label: "看屏幕", hint: "脚本找不到按钮时，看截图找位置；要能看图的模型", vision: true, configured: true, route: { provider: "myco", model: "uhub-optic-plus", protocol: "openai", json: "none", price: { input: 1, cachedInput: 0.1, output: 4 } } },
    { id: "sma_text", label: "SMA 文本与分析", hint: "SMA 脚本的文案、关键词、回复判断、GEO 和舆情分析", vision: false, configured: true, route: { provider: "myco", model: "uhub-muse-lite", protocol: "openai", json: "none", price: { input: 0.5, cachedInput: 0.5, output: 2 } } },
    { id: "sma_vision", label: "SMA 视觉识别", hint: "SMA 脚本的语义定位、截图解析、自愈和图文分析", vision: true, configured: true, route: { provider: "myco", model: "uhub-optic-plus", protocol: "openai", json: "none", price: { input: 1, cachedInput: 0.1, output: 4 } } },
    { id: "sma_image", label: "SMA 图片生成", hint: "SMA 脚本生成评论配图和表情包，需要 Images 兼容接口", vision: false, configured: false, route: null },
  ],
  vmaos: { configured: true, accessKey: "ak1…f3e" },
};
const adbMode = new URLSearchParams(location.search).get("adb");
let adbSt: any = { phase: adbMode ? "missing" : "found", path: adbMode ? null : "/opt/homebrew/bin/adb", version: adbMode ? null : "1.0.41 (35.0.2-12147458)", source: adbMode ? null : "system",
  downloaded: null, total: null, error: null, failedStep: null, dismissed: adbMode === "dismissed", installDir: "/Users/you/.loop/platform-tools", os: "darwin",
  urls: ["https://dl.google.com/android/repository/platform-tools-latest-darwin.zip", "https://mirrors.cloud.tencent.com/AndroidSDK/platform-tools-latest-darwin.zip"] };
// First run: `/?mock&first` (no phones, no accounts). `&devices=none|unauth|offline` sets what adb
// sees (default one USB phone); `&keys=0` = no cloud AK / SK yet. `__mockDevices([...])` changes it live.
const q0 = new URLSearchParams(location.search);
const signedOut = { loggedIn:false, username:"", displayName:"", email:null, phone:null, appId:"", key:"none", keyError:null, outOfCredits:false, clientId:"loop-desktop" };
const signedIn = { ...signedOut, loggedIn:true, username:"13800138000", displayName:"阿雷", phone:"138****8000", appId:"loop", key:"ok" };
const mockAccount = window as any;
mockAccount.__acct ??= (q0.has("first") && !q0.has("signedIn")) || q0.has("signedOut") ? signedOut : signedIn;
function setMockAccount(state: typeof signedOut | typeof signedIn) {
  mockAccount.__acct = state;
  mockAccount.__mockEmit?.("loop://account", state);
  return { done:true };
}
const mockInstalls = new Map<string, number>();
const diagnosing = new Set<string>();
const verifiedAbilities = new Set<string>();
if (q0.has("first")) { accounts.splice(0); phones.splice(0); today.asks = []; today.drafts = []; today.recent = []; }
let cloudKeys = q0.get("keys") !== "0";
const DEV_SETS: Record<string, any[]> = {
  none: [],
  unauth: [{ serial: "R5CT40ABCDE", online: false, model: null, state: "unauthorized", transport: "usb" }],
  offline: [{ serial: "JVHYDIKFS8INIBCY", online: false, model: null, state: "offline", transport: "usb" }],
  usb: [{ serial: "JVHYDIKFS8INIBCY", online: true, model: "PFTM20", state: "device", transport: "usb" }],
};
let mockDevs: any[] = q0.get("devices") ? DEV_SETS[q0.get("devices")!] ?? [] : q0.has("first") ? DEV_SETS.usb : [{ serial: "172.25.58.1:5555", online: true, model: "24031PN0DC", state: "device", transport: "tcp" }];
(window as any).__mockDevices = (k: string | any[]) => { mockDevs = typeof k === "string" ? DEV_SETS[k] ?? [] : k; };
// ?mock&sma=missing|fail|ready，用于检查环境面板，不访问本机运行时。
const smaMode = q0.get("sma");
const smaDir = "~/.loop/sma";
let smaTimer: number | undefined;
const sampleTool = (version: string, path: string) => ({ version, path });
const installed = {
  wheel: sampleTool("1.5.0", `${smaDir}/sma_autoui-1.5.0-py3-none-any.whl`),
  sma: sampleTool("1.5.0", `${smaDir}/venv/bin/python`),
  appium: sampleTool("2.11.5", `${smaDir}/npm/bin/appium`),
  driver: sampleTool("4.2.9", `${smaDir}/appium/node_modules/appium-uiautomator2-driver`),
};
let sma: SmaEnvState = {
  phase: smaMode === "ready" ? "done" : "", revision: 1, stage: "check", error: null, installDir: smaDir,
  scripts: sharedSpecs.map(spec => spec.id), bundleVersion: "1.5.0", bundleSource: "bundle", doctor: smaMode === "ready" ? false : null, ready: smaMode === "ready", canInstall: smaMode !== "ready",
  tools: {
    wheel: installed.wheel,
    adb: sampleTool("1.0.41", "/opt/homebrew/bin/adb"), java: sampleTool("17.0.12", "/Library/Java/JavaVirtualMachines/jdk-17/Contents/Home/bin/java"),
    ...(smaMode !== "missing" ? { python: sampleTool("3.12.12", "/opt/homebrew/bin/python3.12"), node: sampleTool("v24.12.0", "/usr/local/bin/node"), npm: sampleTool("11.12.0", "/usr/local/bin/npm") } : {}),
    ...(smaMode === "ready" ? installed : {}),
  },
};
function emitSma(change: Partial<SmaEnvState>) {
  sma = { ...sma, ...change, revision: sma.revision + 1 };
  (window as any).__mockEmit?.("loop://sma-env", sma);
}
function mockSmaInstall() {
  clearTimeout(smaTimer);
  const stages = [...(sma.tools.python ? [] : ["python", "node"]), "venv", "sma", "appium", "driver", "verify"];
  const next = () => {
    const stage = stages.shift();
    if (!stage) {
      emitSma({ phase: "done", ready: true, doctor: true, canInstall: false, tools: {
        python: sampleTool("3.12.11", "~/.loop/sma/runtime/python/bin/python3.12"),
        node: sampleTool("v24.12.0", "~/.loop/sma/runtime/node/bin/node"),
        npm: sampleTool("11", "~/.loop/sma/runtime/node/bin/npm"),
        ...sma.tools, ...installed,
      } });
    } else if (smaMode === "fail" && stage === "driver") {
      emitSma({ phase: "error", stage, error: "下载驱动超时" });
    } else {
      emitSma({ phase: "installing", stage, error: null });
      smaTimer = window.setTimeout(next, 1500);
    }
  };
  next();
}
const emitAdb = () => { (window as any).__mockEmit?.("loop://adb", { ...adbSt }); };
let adbTimer: any = null;
function mockInstall() {
  if (adbTimer) return;
  const total = 16_110_554;
  adbSt = { ...adbSt, phase: "downloading", downloaded: 0, total, error: null, failedStep: null };
  emitAdb();
  adbTimer = setInterval(() => {
    if (adbSt.phase === "downloading") {
      adbSt = { ...adbSt, downloaded: Math.min(total, adbSt.downloaded + 1_200_000) };
      if (adbMode === "fail" && adbSt.downloaded > total / 2) {
        adbSt = { ...adbSt, phase: "error", error: "下载失败：连接超时", failedStep: "download", downloaded: null, total: null };
        clearInterval(adbTimer); adbTimer = null;
      } else if (adbSt.downloaded >= total) adbSt = { ...adbSt, phase: "extracting" };
    } else if (adbSt.phase === "extracting") adbSt = { ...adbSt, phase: "verifying" };
    else if (adbSt.phase === "verifying") {
      adbSt = { ...adbSt, phase: "found", path: "/Users/you/.loop/platform-tools/adb", version: "1.0.41 (36.0.0-13206524)", source: "loop", downloaded: null, total: null };
      clearInterval(adbTimer); adbTimer = null;
    }
    emitAdb();
  }, 300);
}
const loopModels = [
  { id: "claude-haiku-5-5", protocol: "anthropic", price: { input: 0.648, cachedInput: 0.0648, output: 3.24 }, priceFrom: "list" },
  { id: "claude-opus-5-5", protocol: "anthropic", price: { input: 25.92, cachedInput: 1.296, output: 129.6 }, priceFrom: "list" },
  { id: "claude-sonnet-5-5", protocol: "anthropic", price: { input: 12.96, cachedInput: 0.648, output: 64.8 }, priceFrom: "list" },
  { id: "deepseek-v4.1-flash-1017", protocol: "openai", price: { input: 2, cachedInput: 0.04, output: 8 }, priceFrom: "list" },
  { id: "gemini-3.8-flash-c-gcp", protocol: "openai", price: { input: 5.4, cachedInput: 0.54, output: 27 }, priceFrom: "list" },
  { id: "glm-5.3", protocol: "openai", price: { input: 8, cachedInput: 2, output: 28 }, priceFrom: "list" },
  { id: "gpt-6-sol", protocol: "openai", price: { input: 12.96, cachedInput: 1.296, output: 64.8 }, priceFrom: "list" } ];

const mockTaken = new Set<string>();
let mockChanges: any[] = [{ kind: "persona", accountId: "shuyu", handle: "@树语", label: "更新了 @树语 的人物背景", undone: false,
  before: { name: "树语", voice: "佛系", rules: ["遵纪守法"], bio: "", goal: "" },
  after: { name: "树语", voice: "佛系", rules: ["遵纪守法"], bio: "28 岁，住在杭州，做过三年幼师。周末常带孩子去海边、山里，随手拍，不修图。\n说话温和，不争辩，不追热点。", goal: "" } }];
const mockExchange:Record<string,any>={};
let mockTransfers: any[] = [
  { id: "x1", batch: "b1", phoneId: "A", phoneName: "树语", direction: "down", name: "IMG_20261118_1023.jpg", localPath: "/Users/me/Downloads/Loop/IMG_20261118_1023.jpg", remotePath: "/sdcard/DCIM/Camera/IMG_20261118_1023.jpg", size: 3_400_000, done: 3_400_000, status: "done", error: "", createdAt: now - H, startedAt: now - H, endedAt: now - H + 4000, folder: false, files: 0 },
  { id: "x2", batch: "b2", phoneId: "B", phoneName: "小鹿", direction: "up", name: "周末早午餐.mp4", localPath: "/Users/me/Movies/周末早午餐.mp4", remotePath: "/sdcard/Download/Loop/周末早午餐.mp4", size: 120_000_000, done: 0, status: "failed", error: "空间不够了", createdAt: now - 2 * H, startedAt: now - 2 * H, endedAt: now - 2 * H + 30000, folder: false, files: 0 },
];
/** A transfer that runs in the mock: progress events every 600 ms. */
function mockXfer(phoneId: string, direction: string, files: { name: string; size: number; folder?: boolean; files?: number }[]) {
  const phone = phones.find((p: any) => p.id === phoneId);
  const batch = `b${Date.now()}`;
  const ts = files.map((f, i) => ({ id: `${batch}-${i}`, batch, phoneId, phoneName: phone?.name ?? "", direction, name: f.name, localPath: `/Users/me/Downloads/Loop/${f.name}`, remotePath: `/sdcard/Download/Loop/${f.name}`, size: f.size, done: 0, status: i === 0 ? "running" : "queued", error: "", createdAt: Date.now(), startedAt: Date.now(), endedAt: null as number | null, folder: !!f.folder, files: f.files ?? 0 }));
  mockTransfers = [...ts, ...mockTransfers];
  const timer = setInterval(() => {
    const t = mockTransfers.find((x) => x.batch === batch && (x.status === "running" || x.status === "queued"));
    if (!t) return clearInterval(timer);
    if (t.status === "queued") t.status = "running";
    t.done = Math.min(t.size, t.done + t.size / 12);
    if (t.done >= t.size) { t.status = "done"; t.endedAt = Date.now(); }
    mockTransfers = [...mockTransfers];
    (window as any).__mockEmit?.("loop://transfer", { ...t });
  }, 600);
  return ts;
}

let mockPaused = [{ id: "a3", handle: "@猫与书房", note: "连续 3 次失败：找不到「消息」按钮" }];
const routineHolds=new Map<string,import("./routines/model").Row["hold"]>();
let mockJobs: any[] = [
  { id: "j1", accountId: "shuyu", handle: "@树语", phoneId: "A", skillId: "xhs.reply_comments", schedule: "every 2h jitter 15m", trust: "confirm", enabled: true, nextAt: at(15), lastAt: at(11), runs30d: 41, ok30d: 40, params: {} },
  { id: "j2", accountId: "shuyu", handle: "@树语", phoneId: "A", skillId: "xhs.read_stats", schedule: "at 07:30,19:30 jitter 10m", trust: "auto", enabled: true, nextAt: at(19, 30), lastAt: at(7, 31), runs30d: 58, ok30d: 57, params: {} },
  { id: "j3", accountId: "shuyu", handle: "@树语", phoneId: "A", skillId: "xhs.warmup", schedule: "at 12:00,18:00 jitter 40m", trust: "confirm", enabled: false, nextAt: null, lastAt: null, runs30d: 0, ok30d: 0, params: {} },
  { id: "j4", accountId: "a2", handle: "@小鹿的厨房", phoneId: "B", skillId: "xhs.reply_comments", schedule: "every 1h", trust: "sample", enabled: true, nextAt: at(14), lastAt: at(13), runs30d: 120, ok30d: 117, params: {} },
];
let mockRuns: any[] = [
  { id: "u1", jobId: "j1", accountId: "shuyu", handle: "@树语", phoneId: "A", skillId: "xhs.warmup", status: "running", held: false, manual: false, plannedAt: Date.now() - 600000, startedAt: Date.now() - 300000, blocked: null },
  { id: "u2", jobId: "j2", accountId: "shuyu", handle: "@树语", phoneId: "A", skillId: "xhs.read_stats", status: "queued", held: false, manual: true, plannedAt: Date.now() - 3 * H, startedAt: null, blocked: null },
  { id: "u3", jobId: null, accountId: "a3", handle: "@猫与书房", phoneId: "C", skillId: "xhs.morning_check", status: "queued", held: false, manual: false, plannedAt: Date.now() - 30 * H, startedAt: null, blocked: "账号已暂停：连续 3 次失败：找不到「消息」按钮" },
];

const profileSkills = platforms.filter(p => ["bilibili", "douyin", "kuaishou", "weibo", "xhs"].includes(p.id))
  .map(p => ({ id: p.id + ".profile_sync", title: "同步" + p.name + "账号资料", app: p.package,
    version: 1, about: "从" + p.name + "本人主页同步账号资料。", schedule: "manual", trust: "confirm",
    commits: [], accounts: [], runs30d: 0, ok30d: 0, params: [] }));
let mockSkills: any[] = [
  ...profileSkills.map(k => ({id: k.id, name: k.title, description: k.about, icon: "◇", tools: [],
    source: "builtin", path: "skills/" + k.id.replace(".", "/") + "/SKILL.md", enabled: true, instructions: k.about})),
  ...[
    ["warmup", "养号", "按话题浏览笔记，默认只看。"],
    ["reply_comments", "回评论", "核对留言并按账号口吻拟回复。"],
    ["read_stats", "读数据", "刷新粉丝和近期作品表现。"],
    ["morning_check", "晨检", "检查登录状态和本人主页。"],
    ["publish", "发布", "核对素材和文案，确认发布范围。"],
  ].map(([key,name,description]) => ({id: "xhs."+key, name, description, icon: "◇", tools: [], source: "builtin", path: "skills/phone/xhs/"+key+"/SKILL.md", enabled: true, instructions: description})),
  { id: "conversation.general.write-doc", name: "写文档", description: "把想法、资料或附件整理成结构清楚的文档：方案、总结、说明、清单", icon: "✎", tools: [], source: "builtin", path: "/Applications/Loop.app/skills/conversation/general/write-doc/SKILL.md", enabled: true, instructions: "把用户给的想法整理成结构清楚的文档……" },
  { id: "conversation.general.web-search", name: "网页搜索", description: "上网查最新的信息（热点、平台规则、同类账号、行业数据），回答时附上来源", icon: "⌕", tools: ["web_search", "fetch_page"], source: "builtin", path: "/Applications/Loop.app/skills/conversation/general/web-search/SKILL.md", enabled: true, instructions: "先搜再答，附上来源……" },
  { id: "conversation.general.xhs-copy", name: "小红书文案", description: "按账号人设写笔记标题、正文和话题标签，给几个版本挑", icon: "✦", tools: [], source: "builtin", path: "/Applications/Loop.app/skills/conversation/general/xhs-copy.md", enabled: true, instructions: "按人设写……" },
  { id: "conversation.general.review", name: "数据复盘", description: "用账号的真实数据复盘：哪些笔记好、为什么、接下来怎么调整", icon: "◫", tools: [], source: "builtin", path: "/Applications/Loop.app/skills/conversation/general/review.md", enabled: true, instructions: "用真实数据复盘……" },
  { id: "conversation.general.dynamic-ui", name: "dynamic-ui", description: "在文字回答旁边内联展示图表、架构图、交互 demo 或对比分析", icon: "▦", tools: [], source: "builtin", path: "/Applications/Loop.app/skills/conversation/general/dynamic-ui/SKILL.md", enabled: true, instructions: "用紧凑的可视化内容让回答更清晰……" },
  { id: "user:weekly-plan", name: "周计划", description: "用户要排下周发什么、什么时候发时用：按账号最近的数据和人设，排一份下周的发布计划", icon: "◷", tools: [], source: "user", path: "/Users/me/.loop/skills/weekly-plan/SKILL.md", enabled: true, instructions: "这一轮用户要一份下周的发布计划……" },
];
function sampleUsage(calls7d = 0, calls30d = 0, total = 0, idleDays = 0) {
  return { calls7d, calls30d, total, idleDays, firstSeenAt: now - (total ? 90 : idleDays) * 24 * H,
    lastUsedAt: total ? now - idleDays * 24 * H : null };
}
const mockUsage: Record<string, ReturnType<typeof sampleUsage>> = {
  "conversation.general.write-doc": sampleUsage(2, 7, 28, 2),
  "conversation.general.web-search": sampleUsage(9, 32, 60, 0),
  "conversation.general.xhs-copy": sampleUsage(0, 2, 8, 18),
  "conversation.general.review": sampleUsage(0, 0, 0, 32),
  "conversation.general.dynamic-ui": sampleUsage(),
  "user:weekly-plan": sampleUsage(0, 0, 4, 46),
};
let mockMcp: any[] = [
  { name: "filesystem", description: "", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/Documents"], cwd: "", url: "", env: {}, headers: {}, enabled: true, chat: true, errand: false, approvedAt: 1795000000000, tools: { append_file: "exec" }, commandFound: true, commandPath: "/opt/homebrew/bin/npx" },
  { name: "notes", description: "", command: "uvx", args: ["notes-mcp", "--db", "~/notes.db"], cwd: "", url: "", env: { NOTES_TOKEN: "••••••" }, headers: {}, enabled: true, chat: true, errand: false, approvedAt: null, tools: {}, commandFound: false, commandPath: null },
];
let mockAlways: any[] = [{ server: "filesystem", tool: "create_directory" }];
let mockAudit: any[] = [
  { ts: Date.now() - 60_000, thread: "t1", scope: "chat", source: "mcp:filesystem", tool: "read_text_file", level: "read", argsHash: "9f2c1a7b3d4e5f60", argsPreview: '{"path":"/Users/me/Documents/周计划.md"}', decision: "auto", ms: 41, isError: false, resultBytes: 1820, note: "" },
  { ts: Date.now() - 45_000, thread: "t1", scope: "chat", source: "mcp:filesystem", tool: "write_file", level: "exec", argsHash: "1b7d0c2e8a9f4433", argsPreview: '{"path":"/Users/me/Documents/下周计划.md","content":"# 下周发布计划…"}', decision: "allow-once", ms: 66, isError: false, resultBytes: 24, note: "" },
  { ts: Date.now() - 20_000, thread: "t1", scope: "chat", source: "mcp:filesystem", tool: "edit_file", level: "exec", argsHash: "c4e51a0b77d29988", argsPreview: '{"path":"/etc/hosts","edits":[…]}', decision: "deny", ms: null, isError: false, resultBytes: null, note: "" },
];
let mockPlugins: any[] = [
  { id: "notes-kit", name: "notes-kit", version: "1.2.0", description: "笔记小工具：总结笔记、按标签整理，并检查写入类调用", dir: "/Users/me/.loop/plugins/notes-kit",
    skills: [{ id: "summarize", name: "总结", description: "用户要总结笔记时用" }],
    mcp: [{ name: "notes-kit_db", commandLine: "/Users/me/.loop/plugins/notes-kit/bin/serve --root /Users/me/.loop/plugins/notes-kit/data" }],
    hooks: [{ id: "notes-kit:PreToolUse-1", event: "PreToolUse", matcher: "mcp__notes-kit_db__.*", command: "/Users/me/.loop/plugins/notes-kit/check.sh", timeout: 5, enabled: true, origin: "notes-kit", approvedAt: null }],
    skippedHooks: 1, enabled: true, chat: true, errand: false, approvedAt: null, needsApproval: true },
  { id: "writing-pack", name: "writing-pack", version: "0.3.0", description: "写作技能包：标题、开头、结尾各一个技能", dir: "/Users/me/.loop/plugins/writing-pack",
    skills: [{ id: "title", name: "起标题", description: "给笔记起 5 个标题" }, { id: "intro", name: "写开头", description: "写三个版本的开头" }],
    mcp: [], hooks: [], skippedHooks: 0, enabled: false, chat: true, errand: false, approvedAt: 1795000000000, needsApproval: false },
];
let mockHooks: any[] = [
  { id: "hk_1", event: "PreToolUse", matcher: "mcp__filesystem__(write|edit).*", command: "echo '不允许改文件' >&2; exit 2", timeout: 10, enabled: true, origin: "", approvedAt: 1795000000000 },
  { id: "hk_2", event: "Stop", matcher: "", command: "cat >> ~/loop-answers.jsonl", timeout: 60, enabled: false, origin: "", approvedAt: null },
];
let mockClaude: any = {
  found: true,
  skills: [{ id: "pdf-notes", name: "PDF 笔记", detail: "整理 PDF 成要点", exists: false }, { id: "weekly-plan", name: "周计划", detail: "排下周发布计划", exists: true }],
  mcp: [{ id: "everything", name: "everything", detail: "npx -y @modelcontextprotocol/server-everything", exists: false }],
  hooks: [{ id: "claude:PostToolUse-1", name: "PostToolUse", detail: "PostToolUse（Edit） → prettier --write", exists: false }],
  plugins: [{ id: "frontend-kit", name: "frontend-kit", detail: "3 个技能 · 0 个 MCP · 1 个 hook", exists: false }],
};
import {mockCreative} from "./mockCreative";
import { mockAigc } from "./mockAigc";
import { mockMeeting } from "./mockMeeting";
const mockCatalog = Object.values(import.meta.glob<import("../../spaces/sdk").SpaceManifest>("../../spaces/*/space.json", { eager: true, import: "default" }))
  .sort((a,b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id))
  .map(m => ({ ...m, available: true, apps: [], skillPrefixes: m.skillPrefixes ?? [] }));
const mockInstalled = () => mockCatalog.map(m => m.id).filter(id => !localStorage.getItem(`mock.hidden.${id}`));
let mockThreads: import("./api").ThreadView[] = [
  { id: "t1", title: "回评论节奏", sub: "好，已经交给 @树语", createdAt: now - H, lastAt: now - 30 * 60000, refs: [] as string[], projectId: "p1" },
  { id: "t2", title: "下周发布计划", sub: "# 下周发布计划", createdAt: now - 3 * H, lastAt: now - 2 * H, refs: [] as string[], projectId: "p1" },
  { id: "t3", title: "搜周末去哪儿", sub: "搜哪个城市的？", createdAt: now - 20 * 60000, lastAt: now - 60000, refs: [] as string[] },
];
let mockProjects = [{ id: "p1", name: "账号增长", description: "持续提升小红书账号的内容和互动表现", createdAt: now - 7 * H, updatedAt: now - 30 * 60000, threadCount: 2 }];
// 手机任务 (thread t3): a card started, Loop asking on the way; a second card not started yet.
let mockErrands: any[] = [{
  id: "err1", threadId: "t3", messageId: "m31", phoneId: "A", goal: "在小红书搜「周末去哪儿」，把前 5 篇笔记的标题和点赞数整理给我", app: "com.xingin.xhs",
  status: "asking", steps: ["打开小红书", "点「搜索」", "输入「周末去哪儿」", "点「搜索」"], question: { kind: "ask", text: "搜出来有「上海」和「杭州」两个方向，要哪个？", options: ["上海", "杭州", "都要"] },
  result: null, error: null, runId: "r1", costCny: 0.08, skillId: null, skillTitle: null, createdAt: now - 10 * 60000, endedAt: null,
}];
let mockComputerTasks: any[] = [{ id: "computer-demo", threadId: "t2", messageId: "", goal: "把工作区里的报告整理成一份 Markdown 摘要", workdir: "/Users/you/.loop/workspace/computer-demo", status: "running", codexThreadId: "thread-demo", model: "gpt-6-astra", sandbox: "workspace-write", network: false, steps: ["读取工作区文件", "整理摘要"], result: null, error: null, costCny: 0, createdAt: now, startedAt: now, endedAt: null }];
let mockDoneMsg = false;
mockErrands.push({ ...mockErrands[0], id: "errDone", messageId: "m31", status: "done", question: null, result: "前 5 篇……", endedAt: now - 50000, saving: false, skillRemoved: new URLSearchParams(location.search).has("removed") });
if (new URLSearchParams(location.search).has("removed")) { mockErrands[1].skillId = "mine.t0"; mockErrands[1].skillTitle = "搜周末去哪儿"; }
if (smaMode === "task" || smaMode === "setup") {
  mockThreads[2].title = "SMA 小红书浏览";
  mockThreads[2].sub = "已安排浏览";
  Object.assign(mockErrands[0], { mode: "sma", goal: "SMA · 小红书限时浏览 · @树语", steps: [], runId: null, costCny: 0,
    status: "running", question: null });
}
const mockT3 = () => smaMode === "setup" ? [
  { id: "sma1", role: "user", text: "在小红书浏览一分钟", at: now - 5000, meta: null, action: null },
  { id: "sma2", role: "loop", text: "这件事由「小红书限时浏览」执行。Loop 会自动准备 SMA 环境，请稍后重试。", at: now, meta: null, action: {kind:"open", page:"sma", label:"查看环境"} },
] : smaMode === "task" ? [
  { id: "m30", role: "user", text: "在小红书浏览 60 秒", action: null, meta: null, at: now - 10000 },
  { id: "m31", role: "loop", text: "已安排在小红书浏览 60 秒。", at: now, meta: null, action: {kind:"do", goal:mockErrands[0].goal, phoneId:"A", errandId:"err1"} },
] : [
  { id: "m30", role: "user", text: "帮我在小红书搜一下周末去哪儿，把前 5 篇的标题和点赞数整理给我", action: null, meta: null, at: now - 12 * 60000 },
  { id: "m31", role: "loop", text: "好。我在「树语」这部手机上打开小红书，搜「周末去哪儿」，把前 5 篇笔记的标题和点赞数列给你。\n点下面的开始，Loop 就去手机上做，有问题会在这里问你。", at: now - 11 * 60000, meta: null,
    action: { kind: "do", goal: mockErrands[0].goal, phoneId: "A", app: "com.xingin.xhs", label: "让 Loop 去做", errandId: "err1" } },
  { id: "m32", role: "loop", text: mockErrands[0].question?.text ?? "搜出来有「上海」和「杭州」两个方向，要哪个？", at: now - 60000, meta: null, action: { kind: "errand", errandId: "err1", stage: "ask", phoneId: "A", options: ["上海", "杭州", "都要"] } },
  { id: "m32d", role: "loop", text: "搜好了：前 5 篇是……\n\n要把这次的做法存成流程吗？以后一句话就能再做，也能定时做。", at: now - 45000, meta: null,
    action: { kind: "errand", errandId: "errDone", stage: "done", phoneId: "A", done: mockDoneMsg } },
  { id: "m33", role: "user", text: "再帮 @树语 发一条笔记，标题「海边看云」，图用相册里最新那张，发出去", action: null, meta: { mentions: ["@树语"] }, at: now - 30000 },
  { id: "m34", role: "loop", text: "好，用「树语」这部手机发：标题「海边看云」，配相册里最新的一张图。点下面的开始，Loop 就去手机上做。", at: now - 20000, meta: null,
    action: { kind: "do", goal: "用小红书发一条图文笔记：标题「海边看云」，图片用相册里最新的一张，发布出去", phoneId: "A", app: "com.xingin.xhs", label: "让 Loop 去做" } },
];

let teach: any = { phoneId: null, serial: null, startPackage: null, steps: [], ready: false };
const searchDemos = new Map<string, number>();
let phoneEngineSettings: PhoneEngineSettingsView = { enabled: false, source: "settings", screenshots: false, routesPath: null, error: null };
let confirmedBaseUrl: string | null = null;
const modelCap = (id: CapView["id"]) => settingsView.caps.find((c) => c.id === id)!;
function saveMockModel(cap: CapView["id"], route: RouteCfg, provider: ProviderInput) {
  const p = settingsView.providers[provider.id];
  settingsView.providers = { ...settingsView.providers, [provider.id]: {
    ...p, auth: p?.auth ?? "", name: provider.name, baseUrl: provider.baseUrl, builtin: provider.builtin,
    keySet: !!p?.keySet || !!provider.apiKey, keyHint: provider.apiKey ? "sk-…new" : p?.keyHint ?? "",
  } };
  if (cap === "locate") settingsView.locateOverride = true;
  settingsView.caps = settingsView.caps.map((c) => {
    const next = c.id === cap || (cap === "phone" && c.id === "locate" && !settingsView.locateOverride) ? route : c.route;
    return { ...c, route: next, configured: !!next && !!settingsView.providers[next.provider]?.keySet };
  });
  return { ...settingsView };
}
let experienceEnabled = true;
let reportHistory: import("./api").ReportReceipt[] = [];
let diagnosticOffline = q0.get("diagnostic") === "offline";
let feedbackView: import("./api").LearningFeedback = {
  canErase: true, erasePending: false,
  mode: "off", sinceMs: null, scope: "", destination: "https://feedback.example.invalid", idleEnabled: true,
  partitions: q0.has("first") ? [] : [
    { scope: "demo-100001", phone: "测试手机", app: "小红书", lastSync: null, failed: false, pending: 0 },
    { scope: "demo-100002", phone: "测试手机", app: "抖音", lastSync: null, failed: false, pending: 0 },
  ],
};
let idleLearningView: import("./api").IdleLearningView = {
  exploration: { choices: q0.has("emptyKnowledge") ? [] : phones.slice(0,2).map(phone => ({
    scope: phone.id + "-com.xingin.xhs-", label: phone.name + " · 小红书",
  })), pending: null },
  config: { enabled: true, maxPerWindow: 3, dailyLimit: 0, dailyCostCny: 0, dailyMinutes: 0, staleDays: null },
  todayStart: Date.now() - 8 * 3600 * 1000,
  usage: { count: 1, costCny: 0.12, minutes: 0.8 },
  remainingToday: null,
  learned: [{ id: 1, at: Date.now() - 30 * 60 * 1000, phoneId: "C", app: "com.xingin.xhs", playbookId: "pb-demo", taskText: "在小红书搜索“咖啡豆”，记下前三个笔记标题", reasons: ["stale"], outcome: "success", change: "复验通过", costCny: 0.12, durationMs: 48000 }],
};
import type { Board, Work } from "./cycle";
const mockWork=(id:string,topic:string,evidence:string,accountId="a2"):Work=>{
 const x=accounts.find(x=>x.id===accountId)!;
 return {id,topic,evidence,accountId,handle:x.handle,phoneId:x.phoneId,platform:x.platform,revision:1,
  state:"idea",files:[],brief:"",body:"",tags:"",title:"",threadId:"",runId:"",source:"mock",space:"ops",parent:"",
  mode:"",instructions:"",verification:"",candidate:"",metrics:[],lesson:"",feedback:"",error:"",snoozeUntil:0,
  updatedAt:now,history:[{state:"idea",at:now-H,note:"来自作品对比"}]};
};
// Archived distribution receipts live in history, outside the active Today board.
function mockDistributions(accountId: string): Work[] {
  if (!["a2", "a4"].includes(accountId) || !accounts.some(a => a.id === accountId)) return [];
  const xhs = accountId === "a2";
  return [
    { id: "brunch", title: "周末早午餐", hours: 26, variant: xhs ? "周末早午餐" : "十分钟做一桌早午餐",
      stats: xhs ? [820, 96, 1490] : [1350, 164, 210] },
    { id: "sauce", title: "一份酱汁，三种早餐", hours: 96, variant: xhs ? "早餐酱汁配方" : "早餐这样搭",
      stats: xhs ? [280, 45, 390] : [980, 120, 90] },
  ].map(({id, title, hours, variant, stats: [likes, comments, saves]}) => {
    const taskId = id + "-" + accountId;
    return {
      ...mockWork(taskId, title, "", accountId), taskId, space: "broadcast", state: "reviewed",
      distribution: {id, title}, title: variant, verification: "已核实", submittedAt: now - hours * H,
      metrics: [{at: now - H, likes, comments, saves, source: "模拟数据"}],
    };
  });
}
const board:Board={plans:[],reviews:[],work:[
 ...(accounts.length ? [
   mockWork("w1","一份酱汁，搭配三种早餐","《周末早午餐》互动为平时的 4.2 倍，近期有读者询问酱汁配方。"),
   {...mockWork("w2",samplePost.brief,"你发起的图文创作"),state:"review",contentId:"c1",draftId:"d3",title:samplePost.title,body:samplePost.body,files:["a.jpg","b.jpg"],suggestedAt:now+H*2},
   {...mockWork("w3","阳台种植笔记","手机任务已执行，等待平台确认。","shuyu"),state:"verify",submittedAt:now-H,history:[
      {state:"idea",at:now-3*H,note:"来自作品对比"},{state:"approved",at:now-2*H,note:"审核通过"},
      {state:"verify",at:now-H,note:"等待核实公开"}]},
 ] : [])]};
// Match the mock file picker with a landscape cover and a portrait slide.
function mockPoster(name:string) {
  if(mockPhotos[name])return mockPhotos[name];
  return /\.(mp4|mov)$/i.test(name)?"/mock/release-1920x1080.svg":"/mock/intro-1080x1440.svg";
}
const mockPhotos:Record<string,string>={
  "/mock/封面.png": "/mock/release-1920x1080.svg",
  "/mock/配图.jpg": "/mock/intro-1080x1440.svg",
};
function findWork(id:string,revision:number){
 const w=board.work.find(w=>w.id===id);
 if(!w||w.revision!==revision)throw Error("工作已更新");
 return w;
}
function mockSave(w:Work,state:string){
 w.state=state;w.updatedAt=Date.now();w.revision++;
 w.history.push({state,at:w.updatedAt,note:"演示 · "+state});return {...w}
}
let scheduledPosts: import("../../spaces/sdk").ScheduledPost[] = [];
const mockModes = new Map<string, import("./api").ChatModes>();
const cleanupFolders = [
  { folder: "workspace", path: "~/.loop/workspace", files: [
    ["computer_a32/本周运营复盘.mp4", 2_700_000_000], ["computer_a32/封面.png", 7_820_000],
    ["reports/手机状态报告.docx", 64_300], ["computer_b07/数据汇总.csv", 18_200, true],
  ] },
  { folder: "runs", path: "~/Library/Application Support/com.loop.desktop/runs", files: [
    ["engine-r1/attempt_12/001.png", 5_610_000], ["r2/002.png", 4_480_000], ["r2/001.png", 3_010_000],
  ] },
  { folder: "logs", path: "~/.loop/logs", files: [["loop.1.log", 5_250_000], ["loop.log", 136_000, true]] },
].map(group => ({ ...group, incomplete: false, volume: "local", capacity: 512e9, available: 124e9,
  files: group.files.map(([path, bytes, locked], i) => ({
    path: String(path), id: String(path), bytes: Number(bytes), locked: !!locked, modified: now - (i+1)*H,
  })),
}));

const handlers: Record<string, (a: any) => any> = {
  loop_cleanup_scan: () => structuredClone(cleanupFolders),
  loop_cleanup_history: () => ({ entries: [{key:"old-1",label:"示例手机任务",status:"done",at:now-H}], protected: 1, undo: null }),
  loop_cleanup_open: () => undefined,
  loop_cleanup_delete: ({folder, ids}) => {
    const group = cleanupFolders.find(g => g.folder === folder)!;
    const removed = group.files.filter(f => !f.locked && ids.includes(f.id));
    group.files = group.files.filter(f => !removed.includes(f));
    const bytes = removed.reduce((n, f) => n + f.bytes, 0);
    cleanupFolders.forEach(g => g.available += bytes);
    return { count: removed.length, bytes, failed: ids.length - removed.length };
  },
  loop_chat_runs: () => [],
  loop_chat_inflight: () => null,
  loop_chat_modes: ({threadId, modes}) => {
    if (modes) mockModes.set(threadId, modes);
    return mockModes.get(threadId) ?? {goal: false, fullAccess: false};
  },
  loop_chat_stop: ({threadId}) => {
    for (const task of [...mockErrands, ...mockComputerTasks]) {
      if (task.threadId !== threadId || ["done", "failed", "stopped"].includes(task.status)) continue;
      Object.assign(task, {status: "stopped", question: null, endedAt: Date.now()});
      mockSay(task.phoneId ? "errand" : "computer-task", task);
    }
  },
  loop_broadcast_rewrite: ({input}: {input:{platform:string;title:string;body:string}}) => ({
    title:input.title, body:"【"+input.platform+" 演示改写】\n"+input.body, reason:"模拟生成，仅供核对操作流程",
  }),
  loop_scheduled_posts: () => structuredClone(scheduledPosts),
  loop_schedule_posts: ({copies}: {copies: import("../../spaces/sdk").ScheduledCopy[]}) => {
    if (copies.some(c => !(c.plannedAt > Date.now()))) throw Error("发布时间已过");
    scheduledPosts.push(...copies.map(({post, plannedAt, publishZone},i)=>({
      distribution:post.distribution, id:"mock-"+Date.now()+"-"+i, accountId:post.accountIds[0], plannedAt, publishZone, title:post.title||post.body.slice(0,40), error:null,
    })));
  },
  loop_cancel_scheduled_post: ({id}) => {scheduledPosts=scheduledPosts.filter(p=>p.id!==id)},
  loop_settings: () => ({ ...settingsView }),
  loop_migration_export: () => ({ path: "~/Desktop/LOOP-工作区迁移.loop.tar.gz", accounts: 4, personas: 3, phones: 3, jobs: 6, memories: 12, skills: 2 }),
  loop_migration_preview: () => ({ accounts: 4, personas: 3, phones: 3, jobs: 6, memories: 12, skills: 2, appVersion: "0.2.80", schemaVersion: 69, activeTasks: 1 }),
  loop_migration_apply: () => ({ accounts: 4, personas: 3, phones: 3, jobs: 6, memories: 12, skills: 2, stoppedTasks: 1 }),
  loop_experience: ({ enabled }) => {
    if (typeof enabled === "boolean") experienceEnabled = enabled;
    return { enabled: experienceEnabled, destination: "", lastSent: null, failed: false };
  },
  loop_task_diagnostic: ({ operation: op }) => {
    if (op.op === "history") return { history: [...reportHistory] };
    if (op.op === "withdraw") {
      reportHistory = reportHistory.filter(item => item.id !== op.id);
      return { ok: true };
    }
    if (op.op === "list") return { recent: op.scope === "demo-100001" ? [{key:"mock", at:now-H, outcome:"fail", steps:2}] : [] };
    if (op.op === "preview") return { preview: { previewedAt: Date.now(), digest:"mock", report:{ schema:1, id:"diag-12345678901234567890abcd",
      appHash:"app-0123456789abcdef", appVersion:"9.49.0", loopVersion:"0.2.39", outcome:"fail",
      steps:[{operation:"tap",result:"ok",changed:true,ms:360,source:"builtin"},
        {operation:"input",result:"input_unconfirmed",changed:false,ms:500,source:"planner"}] } } };
    if (diagnosticOffline) { diagnosticOffline = false; throw Error("操作未确认，请查看已提交材料后重试"); }
    const receipt = { id: op.preview.report.id, training: op.training, receivedAt: Date.now(), expiresAt: Date.now()+7*24*H };
    reportHistory = [receipt];
    return receipt;
  },
  loop_erase_feedback: () => {
    const offline = !feedbackView.erasePending && q0.get("feedback") === "offline";
    feedbackView = { ...feedbackView, erasePending: offline, mode: "off", scope: "", sinceMs: null };
    if (offline) throw Error("同步已关闭，云端撤回未确认，联网后请重试");
    reportHistory=[];
    return "已关闭同步，云端已确认撤回本次安装的反馈包、使用回执和主动诊断材料";
  },
  loop_learning_feedback: ({ change }) => {
    if (change) {
      if (change.expectedSince !== feedbackView.sinceMs || q0.get("feedback") === "conflict") throw Error("设置已变化，请重新读取后再保存");
      feedbackView = { ...feedbackView, mode: change.mode, scope: change.scope, sinceMs: change.mode === "off" ? null : Date.now() };
    }
    return { ...feedbackView, idleEnabled: idleLearningView.config.enabled };
  },
  loop_idle_learning: () => idleLearningView,
  loop_set_idle_learning: ({ config }) => {
    if (!config.enabled) idleLearningView.exploration.pending = null;
    return idleLearningView = { ...idleLearningView, config: { ...idleLearningView.config, ...config } };
  },
  loop_idle_explore: ({ request }: {request: import("./api").ExplorationRequest}) => {
    if (q0.has("scopeChanged")) throw Error("手机或账号范围已变化，请刷新");
    const pending = request.action === "cancel" ? null : {id:Date.now(),scope:request.scope,running:false,expires:Date.now()+900000};
    idleLearningView = { ...idleLearningView, exploration: { ...idleLearningView.exploration, pending } };
    if (pending && q0.has("exploreDone")) setTimeout(() => {
      if (idleLearningView.exploration.pending !== pending) return;
      idleLearningView = { ...idleLearningView, exploration: {...idleLearningView.exploration,pending:null},
        learned: [{ id: pending.id, at: Date.now(), phoneId: pending.scope[0]!, app:"com.xingin.xhs", playbookId:"explore:" + pending.scope + ":test", taskText:"探索搜索入口",
          reasons:["exploration"], outcome:"success",change:"已识别入口，可在应用详情中复验",costCny:0,durationMs:3000 }, ...idleLearningView.learned],
        usage: {...idleLearningView.usage, count:idleLearningView.usage.count+1} };
      searchDemos.set(pending.scope,0);
    }, 3000);
    return idleLearningView;
  },
  loop_set_harness: ({ harness }) => { settingsView.harness = harness; return { ...settingsView }; },
  loop_restart_agent: () => true,
  loop_phone_engine_settings: () => {
    const { enabled, source } = phoneEngineSettings;
    const route = modelCap("phone").route;
    const changed = enabled && source === "settings" && route && settingsView.providers[route.provider]?.baseUrl !== confirmedBaseUrl;
    return { ...phoneEngineSettings, error: changed ? "供应商接口地址已变更，请重新确认数据共享选项" : null };
  },
  loop_set_phone_engine: ({ enabled, routesPath, acknowledged }) => {
    if (!enabled) return phoneEngineSettings = { ...phoneEngineSettings, enabled: false, error: null };
    if (!acknowledged) throw "请先确认模型服务的数据共享说明";
    if (!routesPath || !/^(\/|[A-Za-z]:[\\/])/.test(routesPath)) throw "请选择模型路由 JSON 文件，或填写绝对路径";
    return phoneEngineSettings = { enabled, source: "file", routesPath, screenshots: false, error: null };
  },
  loop_save_phone_model: ({ route, provider, shareUiTree, screenshots }) => {
    if (!shareUiTree || !route.model.trim() || route.provider !== provider.id) throw "请确认模型和数据共享选项";
    if (!provider.baseUrl || (!provider.apiKey && !settingsView.providers[provider.id]?.keySet)) throw "请先配置供应商的接口地址和 API Key";
    const next = saveMockModel("phone", route, provider);
    confirmedBaseUrl = provider.baseUrl;
    phoneEngineSettings = { ...phoneEngineSettings, enabled: true, source: "settings", screenshots: !!screenshots, error: null };
    return next;
  },
  loop_reset_locate: () => {
    settingsView.locateOverride = false;
    const { route, configured } = modelCap("phone");
    settingsView.caps = settingsView.caps.map((c) => c.id === "locate" ? { ...c, route, configured } : c);
    return { ...settingsView };
  },
  loop_cloud_status: () => ({ configured: cloudKeys, accessKey: cloudKeys ? "ak1…f3e" : "", path: settingsView.path }),
  loop_list_models: (a: any) => {
    if (a.providerId === "loop") return loopModels;
    if (!a.apiKey && !settingsView.providers[a.providerId]?.keySet) throw "先填 API Key，才能查模型列表";
    throw "拿不到模型列表（HTTP 401，Key 不对或没有权限）。可以直接手动填模型名和价格";
  },
  loop_save_model: ({ cap, route, provider }) => {
    if (cap === "phone") throw "请在手机操作中确认数据共享";
    return saveMockModel(cap, route, provider);
  },
  loop_set_web_research: (a: any) => { settingsView.webResearch = !!a.enabled; return { ...settingsView }; },
  loop_sma_specs: () => sharedSpecs,

  loop_sma_env_state: () => sma,
  loop_sma_env_check: () => { if (!sma.ready) mockSmaInstall(); },
  loop_sma_env_use: ({ key }: { key: SmaPick }) => {
    if (key === "scripts") return emitSma({ scripts: sharedSpecs.map(s => s.id), bundleVersion: "1.0.0", bundleSource: "bundle" });
    const tools = { ...sma.tools, [key]: key === "wheel" ? installed.wheel : sampleTool(key === "node" ? "v24.12.0" : "3.12.12", `/usr/local/bin/${key}`) };
    if (key === "node") tools.npm = sampleTool("11.12.0", "/usr/local/bin/npm");
    emitSma({ tools, canInstall: !!((tools.npm && !tools.driver) || (tools.wheel && tools.python && !tools.sma)) });
  },
  loop_sma_env_install: mockSmaInstall,
  loop_sma_env_cancel: () => { clearTimeout(smaTimer); emitSma({ phase: "cancelled" }); },
  loop_adb_state: () => adbSt,
  loop_codex_status: () => ({ phase: "ready", path: "/Users/you/.loop/codex/0.179.0/package/vendor/aarch64-apple-darwin/bin/codex", version: "0.179.0", downloaded: null, total: null, error: null, installDir: "/Users/you/.loop/codex/0.179.0", packageUrl: "https://registry.npmjs.org/@openai/codex/-/codex-darwin-arm64.tgz", os: "darwin", arch: "arm64" }),
  loop_codex_probe: async () => ({ phase: "ready", path: "/Users/you/.loop/codex/0.179.0/package/vendor/aarch64-apple-darwin/bin/codex", version: "0.179.0", downloaded: null, total: null, error: null, installDir: "/Users/you/.loop/codex/0.179.0", packageUrl: "https://registry.npmjs.org/@openai/codex/-/codex-darwin-arm64.tgz", os: "darwin", arch: "arm64" }),
  loop_codex_install: () => null,
  loop_codex_cancel: () => null,
  loop_adb_check: () => adbSt,
  loop_adb_install: () => { mockInstall(); return null; },
  loop_adb_cancel: () => { clearInterval(adbTimer); adbTimer = null; adbSt = { ...adbSt, phase: "missing", downloaded: null, total: null, failedStep: "download" }; emitAdb(); return null; },
  loop_adb_dismiss: (a: any) => { adbSt = { ...adbSt, dismissed: a.dismissed }; return null; },
  // `?lost=A` shows a phone that dropped while work needs it (waiting for it to come back).
  loop_phones: () => { if(new URLSearchParams(location.search).has("no-phones"))return []; const lost = new URLSearchParams(location.search).get("lost"); return phones.map((p: any) => ({ ...p, linkState:testHealth.get(p.id)?.paused?"paused":undefined, waitingBack: lost && p.id === lost ? { since: Date.now() - 23_000, limitSec: 90 } : null })); },
  // The phone remote (src/mobile): `/mobile.html?mock` is paired; `&unpaired` shows the pairing screen; `&offline` the computer-offline banner.
  remote_status: () => (q0.has("unpaired") ? { paired: false, hostName: null, name: null, selfId: null, status: null } : { paired: true, hostName: "我的 Mac", name: "我的手机", selfId: "me123", status: { state: q0.has("offline") ? "host-offline" : "online" } }),
  remote_pair: async () => { await new Promise((r) => setTimeout(r, 800)); return "我的 Mac"; }, remote_forget: () => null,
  loop_takeover_holders: () => [...mockTaken].map((id) => ({ phoneId: id, client: location.pathname.endsWith("mobile.html") ? { id: "me123", name: "我的手机" } : {id:"desktop",name:"电脑"}, since: Date.now() })), loop_takeover_steal: (a: any) => { mockTaken.add(a.phoneId); return null; },
  loop_weekly_review:()=>({since:Date.now()-7*86400000,completed:36,prompted:4,failures:3,replies:11,cost:7.52,
    repeated:[{accountId:"a3",handle:"@猫与书房",skill:"xhs.reply_comments",count:2}]}),
  loop_desktop_bookmark:({id,mark})=>{
    const ids=new Set<string>(JSON.parse(localStorage.getItem("mock.desktop.bookmarks")??"[]"));
    if(mark)ids.add(id);else ids.delete(id);
    localStorage.setItem("mock.desktop.bookmarks",JSON.stringify([...ids]));
  },
  loop_today: () => structuredClone({...today,desktopBookmarks:JSON.parse(localStorage.getItem("mock.desktop.bookmarks")??"[]"),cycle:board,updatedAt:Date.now(),
    done24h:today.recent.length, failed24h:accounts.length ? runs.filter(r=>r.status==="failed"&&!('recovered' in r && r.recovered)).length : 0,
    asks:[...today.asks,...board.work.filter(w=>["waiting","idea","verify","failed","alert","strategy","followup"].includes(w.state)&&w.snoozeUntil<=Date.now()).map(w=>({id:w.id,accountId:w.accountId,handle:w.handle,phoneId:w.phoneId,title:w.topic,kind:"suggest",payload:{cycleId:w.id},createdAt:w.updatedAt}))],
    drafts:[...today.drafts.filter(d=>d.kind!=="caption"),...board.work.filter(w=>["approved","review"].includes(w.state)).map(w=>({...sampleReview,id:w.draftId,accountId:w.accountId,text:w.body,handle:w.handle,context:{content_id:w.contentId}}))]}),
  loop_cycle_history:({accountId})=>[...board.work.filter(w=>w.accountId===accountId), ...mockDistributions(accountId)],
  loop_cycle_signal:({accountId,kind,title,evidence,key})=>{
    const current=board.work.find(w=>w.id===key);
    if(current)return current;
    const work={...mockWork(key,title,evidence,accountId),state:kind};
    board.work.unshift(work);
    return work;
  },
  loop_cycle_act:({change:c})=>{
    const w=findWork(c.id,c.revision);
    if(c.action==="topic"){
      if(!mockThreads.some(t=>t.id===w.threadId)){
        w.threadId="preview-"+w.id+"-"+Date.now();
        mockThreads.unshift({id:w.threadId,title:w.title||w.topic,sub:"",createdAt:Date.now(),lastAt:Date.now(),memoryAccount:w.accountId,refs:[w.accountId]});
      }
      return w;
    }
    w.snoozeUntil=0;
    switch(c.action){
      case "thread":w.threadId=c.text;return w;
      case "assist":case "auto":w.instructions="请补充一张实拍图和做法，确认后由 LOOP 起草。";w.mode=c.action;return mockSave(w,"waiting");
      case "supply":w.brief=c.text;break;
      case "remove":w.files.splice(c.index,1);break;
      case "edit":case "approve":Object.assign(w,{title:c.title,body:c.body,tags:c.tags});return mockSave(w,c.action==="approve"?"approved":"review");
      case "decline":case "close":w.feedback=c.text;return mockSave(w,c.action==="close"?"closed":"declined");
      case "adjust":w.topic=c.text;return mockSave(w,"waiting");
      case "later":w.snoozeUntil=Date.now()+4*H;break;
      case "verify":w.verification=c.text;return mockSave(w,"tracking");
      case "notPublic":case "moderating":w.snoozeUntil=Date.now()+(c.action==="moderating"?1:4)*H;w.error=c.action==="moderating"?"平台审核中":"暂时无法核实公开";return mockSave(w,"verify");
      case "private":case "rejected":w.error=c.action==="private"?"仅自己可见":"平台拒绝发布";return mockSave(w,"failed");
      case "measure":w.metrics.push({...c,source:"手动记录",at:Date.now()});w.lesson="根据互动调整下一轮选题。";return mockSave(w,"reviewed");
    }
    return mockSave(w,w.state);
  },
  loop_cycle_plan:({settings:x})=>{const a=accounts.find(a=>a.id===x.accountId);if(a&&x.enabled)Object.assign(a,{goal:x.goal});board.plans=[...board.plans.filter(p=>p.accountId!==x.accountId),{...x,revision:x.revision+1,nextAt:Date.now()+x.hours*H,reason:x.enabled?"":"手动暂停"}]},
  loop_cycle_seed:({id,revision})=>findWork(id,revision),
  loop_cycle_upload:({part:p})=>{
    const token=p.token||"img"+Date.now();mockPhotos[token]=(mockPhotos[token]||"")+p.data;
    if(atob(mockPhotos[token]).length<p.size)return {token};
    const w=findWork(p.id,p.revision);const name=token+"-"+p.name;
    mockPhotos[name]="data:image/jpeg;base64,"+mockPhotos[token];w.files.push(name);return {work:mockSave(w,"waiting")};
  },
  loop_workspace_media:({path})=>mockPhotos[path]||(/\.(jpe?g|png)$/i.test(path)?mockPoster(path):""),
  loop_local_media_preview:({path})=>mockPhotos[path]||'',
  loop_cycle_preview:({id,index})=>mockPhotos[board.work.find(w=>w.id===id)!.files[index]]||"-",
  loop_cycle_generate:({id,revision})=>{const w=findWork(id,revision);w.title=w.topic;w.body=w.brief||"用同一份酱汁搭配三种早餐，试试不同口感。";w.tags="#早餐";w.contentId="post-"+id;w.draftId="draft-"+id;w.suggestedAt=Date.now()+H;return mockSave(w,"review")},
  loop_cycle_schedule:({id,revision,at})=>{const w=findWork(id,revision);if(w.state!=="approved")throw Error("请先审核");w.plannedAt=at||Date.now();mockSave(w,"queued");return {plannedAt:w.plannedAt}},
  loop_confirm_post: ({draftId,at,title,body}) => {
    today.drafts=today.drafts.filter(x=>x.id!==draftId);
    Object.assign(samplePost,{status:"scheduled",plannedAt:at ?? Date.now(),title:title ?? samplePost.title,body:body ?? samplePost.body});
    return {plannedAt:samplePost.plannedAt,slippedMs:0};
  },
  loop_cancel_post: ({contentId}) => {
    const w=board.work.find(w=>w.contentId===contentId&&w.state==="queued");if(w)return mockSave(w,"review");
    if(contentId!==samplePost.id || samplePost.status!=="scheduled") throw new Error("没有可取消的排期");
    Object.assign(samplePost,{status:"draft",plannedAt:null});
    today.drafts.push({...sampleReview,id:"review-"+Date.now(),createdAt:Date.now(),text:samplePost.body});
  },
  loop_send_draft: ({id}) => { today.drafts = today.drafts.filter(d=>d.id!==id); },
  loop_drop_draft: ({id}) => { today.drafts = today.drafts.filter(d=>d.id!==id); },
  loop_close_ask: ({id}) => { today.asks = today.asks.filter(a=>a.id!==id); }, loop_accounts: () => accounts, loop_account: (a) => detail(a.id),
  loop_phone_runs: () => runs, loop_trace: () => trace,
  loop_patch_set: (a: any) => { const t: any = trace.find((x: any) => x.patch?.id === a.id); if (t) t.patch = { ...t.patch, status: a.status }; return null; },
  loop_step_shot: () => "data:image/svg+xml;utf8," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="270" height="480"><rect width="270" height="480" fill="#eee"/><rect x="30" y="180" width="210" height="120" rx="12" fill="#fff" stroke="#bbb"/><text x="135" y="225" font-size="13" text-anchor="middle">允许“小红书”发送通知？</text><text x="135" y="275" font-size="14" text-anchor="middle" fill="#1a73e8">允许</text></svg>'),
  loop_test_vision: async () => { await new Promise((r) => setTimeout(r, 600)); return { answered: true, ok: true, model: modelCap("locate").route?.model, ms: 2410, reason: "编号 5 是「我」", costCny: 0.0031 }; }, loop_takeover_state: () => [...mockTaken], loop_takeover: (a: any) => { if (a.take) mockTaken.add(a.phoneId); else { mockTaken.delete(a.phoneId); today.asks = today.asks.filter(x=>x.phoneId!==a.phoneId || !["login","verify","pay","face"].includes(x.kind)); } return null; }, loop_usage: () => usage,
  loop_set_space: ({ id, on }: { id: string; on: boolean }) => {
    if (on) localStorage.removeItem(`mock.hidden.${id}`);
    else localStorage.setItem(`mock.hidden.${id}`, "1");
    return mockInstalled();
  },
  loop_spaces: () => ({ installed: mockInstalled(), catalog: mockCatalog }),
  ...mockCreative,
  ...mockAigc,
  meeting_call: mockMeeting,
  loop_skills: () => [
    { id: "xhs.read_stats", title: "读数据", app: "com.xingin.xhs", version: 4, about: "采集互动数据", schedule: "at 07:30,19:30", trust: "auto", commits: [], accounts: [], runs30d: 0, ok30d: 0, params: [] },
    { id: "sma.xhs/base/xhs_ces_nurturing", title: "SMA · 小红书限时浏览", app: "com.xingin.xhs", version: 1, about: "限时浏览首页", schedule: "at 12:00,18:00 jitter 40m", trust: "confirm", commits: [], accounts: [], runs30d: 0, ok30d: 0, params: [], can: ["浏览首页"], cannot: ["互动"] },
    ...profileSkills,
    { id: "mine.t1", title: "抖音搜视频", app: "com.ss.android.ugc.aweme", version: 1, about: "打开抖音搜一下", schedule: "manual", trust: "confirm", commits: [], accounts: [], runs30d: 3, ok30d: 3,
      params: [{ name: "keyword", title: "搜什么", example: "猫咪", default: null, required: true, type: "text" }] } ],
  loop_live: () => [{ accountId: "a2", handle: "@小鹿的厨房", phoneId: "B", note: "「周末早午餐」互动是平时的 4.2 倍 · 接管中", title: "周末早午餐", publishedAt: now - 2 * H,
    series: [[now - 110 * 60000, 40], [now - 90 * 60000, 160], [now - 70 * 60000, 420], [now - 50 * 60000, 760], [now - 30 * 60000, 1100]], median: 300,
    comments: [{ draftId: "d1", user: "阿花", text: "看饿了！求酱汁配方", reply: "下周就出酱汁教程～先收藏不迷路", status: "pending", at: now - 600000 }, { draftId: "d9", user: "Momo", text: "第二次翻车太真实了", reply: "失败是这个厨房的传统（认真脸）", status: "sent", at: now - 1200000 }] }],
  loop_posts: () => [
    { accountId: "a2", handle: "@小鹿的厨房", title: "周末早午餐", likes: 820, comments: 96, saves: 1490, saveRatio: 1.82, vsUsual: 4.2, delta: 340, readAt: now - 600000, brief: "周末 brunch", publishedAt: now - 2 * H },
    { accountId: "shuyu", handle: "@树语", title: "去吹海风看云海，把周末交给大好河山", likes: 12, comments: 2, saves: 3, saveRatio: 0.25, vsUsual: 6.8, delta: 1, readAt: now - 3 * H, brief: null, publishedAt: null },
    { accountId: "shuyu", handle: "@树语", title: "谁家小孩这么玩？？", likes: 2, comments: 0, saves: 0, saveRatio: 0, vsUsual: 0.8, delta: 0, readAt: now - 3 * H, brief: null, publishedAt: null } ],
  loop_calendar: () => [
    { accountId: "shuyu", at: at(7, 22), kind: "morning_check", title: "晨检", status: "done", phoneId: "A" },
    { accountId: "shuyu", at: at(9), kind: "reply_comments", title: "回评论", status: "done", phoneId: "A" },
    { accountId: "shuyu", at: at(11), kind: "reply_comments", title: "回评论", status: "done", phoneId: "A" },
    { accountId: "a2", at: at(10), kind: "publish", title: "周末早午餐", status: "published", phoneId: "B" },
    { targetKind:"job",targetId:"j4",accountId: "a2", at: at(19, 30) + 86400000, kind: "reply_comments", title: "回评论", status: "planned", phoneId: "B" } ],
  loop_threads: () => mockThreads.map(t => {
    const tasks = [...mockErrands, ...mockComputerTasks].filter(x => x.threadId === t.id);
    const task = tasks.find(x => !["done","failed","stopped"].includes(x.status))
      ?? tasks.sort((a,b) => b.endedAt - a.endedAt)[0];
    const flags = JSON.parse(localStorage.getItem("mock.thread." + t.id) || "{}");
    return { ...t, ...flags, replyStatus: "replied", taskStatus: task?.status };
  }),
  loop_thread_flag: ({ threadId, flag, value }) => {
    if (!mockThreads.some(t => t.id === threadId)) throw Error("话题已移除，请重新选择");
    const key = "mock.thread." + threadId;
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key) || "{}"), [flag]: value }));
  },
  loop_projects: () => mockProjects.map((p) => ({ ...p, threadCount: mockThreads.filter((t: any) => t.projectId === p.id).length })),
  loop_project_create: (a: any) => { const p = { id: `p${Date.now()}`, name: String(a.name), description: String(a.description || ""), createdAt: Date.now(), updatedAt: Date.now(), threadCount: 0 }; mockProjects.unshift(p); return p.id; },
  loop_project_update: (a: any) => { const p = mockProjects.find((x) => x.id === a.id); if (p) Object.assign(p, { name: a.name, description: a.description, updatedAt: Date.now() }); return null; },
  loop_project_delete: (a: any) => { mockProjects = mockProjects.filter((x) => x.id !== a.id); mockThreads.forEach((t: any) => { if (t.projectId === a.id) delete t.projectId; }); return null; },
  loop_thread_project: (a: any) => { const t = mockThreads.find((x: any) => x.id === a.threadId) as any; if (t) t.projectId = a.projectId || undefined; return null; },
  loop_browser: ({action}: {action:{op:string}}) => {
    if(action.op==="alerts")return [];
    if(action.op!=="list") throw Error("演示模式不会操作真实浏览器");
    return {installed:true,proxy:"",jobs:[],results:[],sites:["xhs","douyin","bilibili","channels","kuaishou","weibo","zhihu","youtube","tiktok","instagram","x","facebook","threads","linkedin"].map((id,i)=>({id,global:i>=7})),bindings:accounts.length?[{id:"demo-web",accountId:"a2",handle:accounts[0].handle,platform:"xhs",identity:"演示账号",valid:true,samples:[],health:"online",detail:"已核对登录身份",checkedAt:now,intervalMin:0}]:[]};
  },
  loop_check_post: ({ post }: { post: import("../../spaces/sdk").Post }) => ({
    fingerprint: "mock-only-"+JSON.stringify(post),
    rows: post.accountIds.map(accountId => {
      const account = accounts.find(a => a.id === accountId)!;
      const { platform, handle } = account;
      const blocked = platform === "weibo" ? ["请先在手机上处理隐私协议"]
        : platform === "instagram" && !post.files.length ? ["此平台的普通帖子需要图片或视频"]
        : account.status === "bad" ? [account.statusNote || "账号不可用"]
        : [];
      return { accountId, handle, platform, blocked, review: blocked.length ? [] : ["演示模式，请核对手机上的登录账号"] };
    }),
  }),
  loop_publish_post: ({ post }: { post: import("../../spaces/sdk").Post }) => post.accountIds.map((accountId, index) => {
    const threadId = `demo-post-${Date.now()}-${index}`;
    const taskId = `task-${threadId}`;
    const a = accounts.find(x => x.id === accountId)!;
    mockThreads.unshift({ id: threadId, title: `发帖 · ${a.handle}`, sub: post.body, createdAt: Date.now(), lastAt: Date.now(), memoryAccount:accountId,refs: [accountId] });
    return { accountId, threadId, taskId };
  }),
  loop_computer_tasks: (a: any) => (mockComputerTasks as any[]).filter((e) => e.threadId === a.threadId),
  loop_computer_task_stop: (a: any) => { mockComputerTasks = mockComputerTasks.map((e) => e.id === a.id ? { ...e, status: "stopped", error: "用户停止了任务" } : e); return null; },
  loop_errands: (a: any) => a.threadId.startsWith("demo-post-")
    ? [{ id: `task-${a.threadId}`, threadId: a.threadId, status: "done", result: "演示模式，未实际发布" }]
    : mockErrands.filter((e) => e.threadId === a.threadId),
  loop_thread_plan: (a: any) => (a.threadId === "t3" ? [
    { seq: 1, text: "用相册最新的图写 3 篇文案", status: "done", note: "标题「海边看云」等 3 篇", errandId: null },
    { seq: 2, text: "发布第 1 篇", status: "doing", note: "", errandId: "e1" },
    { seq: 3, text: "明天复盘数据", status: "todo", note: "", errandId: null },
  ] : []),
  loop_errand_start: (a: any) => { const id = `err${mockErrands.length + 1}`; mockErrands.push({ ...mockErrands[0], id, messageId: a.messageId, status: "running", steps: ["打开小红书"], question: null, costCny: 0.01, goal: "用小红书发一条图文笔记：标题「海边看云」，图片用相册里最新的一张，发布出去" }); return id; },
  loop_errand_answer: (a: any) => {
    mockErrands = mockErrands.map((e) => (e.id === a.id ? { ...e, status: "running", question: null, steps: [...e.steps, "点「杭州」"] } : e)); return null; },
  loop_errand_stop: (a: any) => {
    mockErrands = mockErrands.map((e) => e.id === a.id ? { ...e, status:"stopped", question:null, error:"你已停止这项手机任务", endedAt:Date.now() } : e);
    return null;
  },
  loop_errand_continue: (a:any) => {
    mockErrands = mockErrands.map((e) => e.id === a.id ? { ...e, status:"running", error:null, endedAt:null, question:null } : e);
    return null;
  },
  loop_errand_save_skill: async (a: any) => {
    const e = mockErrands.find((x) => x.id === a.id);
    if (e) e.saving = true;
    await new Promise((r) => setTimeout(r, new URLSearchParams(location.search).has("slow") ? 4000 : 400));
    if (e) { e.saving = false; e.skillId = "mine.t1"; e.skillTitle = "搜周末去哪儿"; e.skillRemoved = false; }
    if (a.messageId === "m32d") mockDoneMsg = true;
    return { id: "mine.t1", title: "搜周末去哪儿" };
  },
  loop_skill_titles: () => [{ id: "mine.t1", title: "搜周末去哪儿", removed: false }],
  loop_delete_skill: () => ({ jobs: 0, runs: 0 }),
  loop_refresh_account_profile: ({accountId}) => {
    const account = accounts.find(a => a.id === accountId);
    if (!account) throw Error("找不到这个账号");
    return handlers.loop_run_skill_now({accountId,phoneId:account.phoneId,skillId:account.platform+".profile_sync"});
  },
  loop_run_skill_now: (a:any) => {
    const id=handlers.loop_plan_run({...a,at:Date.now()});
    const acc=accounts.find(x=>x.id===a.accountId);
    if(["xhs.read_stats","xhs.morning_check"].includes(a.skillId) || a.skillId.endsWith(".profile_sync")){
      const start=Date.now();
      setTimeout(()=>{
        mockRuns=mockRuns.filter(r=>r.id!==id);
        runs.push({...runs[0],id,accountId:a.accountId,phoneId:a.phoneId,skillId:a.skillId,handle:acc?.handle??"",status:"done",plannedAt:start,startedAt:start,endedAt:Date.now(),error:null});
      },900);
    }
    return id;
  },
  loop_assign: (a:any) => {
    const account=accounts.find(x=>x.id===a.accountId)!;
    const job=mockJobs.find(x=>x.accountId===a.accountId && x.skillId===a.skillId);
    const item={id:job?.id ?? "job"+Date.now(), phoneId:account.phoneId,handle:account.handle, ...a,enabled:true,nextAt:null};
    mockJobs=[...mockJobs.filter(j=>j!==job),item];
    if(a.now || a.schedule.startsWith("every ")) handlers.loop_plan_run({...a,at:Date.now()});
    return item.id;
  },
  loop_references:()=>Array.from(docs.values()),
  loop_reference_save:({doc,original})=>{
    const id=doc.id || crypto.randomUUID();
    docs.set(id,{...doc,id,updatedAt:Date.now(),revision:doc.revision+1});
    if(original)originals.set(id,original);
    return id;
  },
  loop_reference_original:({id})=>originals.get(id),
  loop_reference_remove:({id})=>{docs.delete(id);originals.delete(id)},
  loop_reference_extract:()=>{throw Error("演示模式不调用模型，请导入文本文件")},
  loop_memory_policy:({change})=>{if(change)memoryPolicy=change;return {...memoryPolicy}},
  loop_memory_confirm:({id})=>{const m=personal.find(m=>m.id===id); if(m)m.status="active"},
  loop_memory_reject:({id})=>{removedMemory.add(id)},
  loop_memories:({scopes,statuses})=>[...personal,...accounts.flatMap(a=>detail(a.id).memories.map(m=>({
    ...m,accountId:a.id,scope:"account",status:"active",updatedAt:m.createdAt
  })))].filter(m=>scopes.includes(m.scope)&&(!statuses.length||statuses.includes(m.status))&&!removedMemory.has(m.id))
    .map(m=>({...m,text:corrected.get(m.id)??m.text,...(corrected.has(m.id)?{meta:{corrected:true}}:{})})),
  loop_memory_add:({scope,kind,text})=>{
    const id=crypto.randomUUID();
    personal.unshift({scope,kind,text,id,source:"you",status:"active",updatedAt:Date.now(),createdAt:Date.now(),accountId:null,hits:0,meta:{},usedAt:null,validUntil:null,subject:null});
    return id;
  },
  loop_memory_update:({id,text})=>{corrected.set(id,text)},
  loop_memory_history:({id})=>[{at:now-H,by:"you",op:"add",reason:"示例记忆"},...(corrected.has(id)?[{at:Date.now(),by:"you",op:"update",reason:"手动修改"}]:[])],
  loop_dream_latest:()=>null,
  loop_dream_now:()=>({id:"mock",stats:{}}),
  loop_add_memory: ({accountId,kind,text})=>{
    const id=crypto.randomUUID();
    (learned[accountId]??=[]).unshift({id,text,kind,source:"you",createdAt:Date.now()});
    return id;
  },
  loop_delete_memory: ({id})=>{removedMemory.add(id)},
  loop_evolution: ({accountId})=>{
    const a=accounts.find(x=>x.id===accountId)!;
    const facts=detail(a.id).memories.map(m=>({
      ...m,at:m.createdAt,account:a.id,platform:a.platform,handle:a.handle
    }));
    const snapshots=a.trend.map((followers,i)=>({at:now-(6-i)*86400000,followers,posts:i===6?detail(a.id).snapshot.posts:[]}));
    if(a.id==="a2"){
      snapshots.splice(-1,0,{at:now-H,followers:85920,posts:[{title:"周末早午餐",likes:360,saves:490,comments:46}]});
      snapshots[snapshots.length-1].at=now-600000;
      const extra=[
        ["identity","【身份】分享家常早餐的上班族"],
        ["audience","【和观众】平时做饭时间有限的新手"],
        ["pattern","【审美】自然光，桌面简单，保留食物质感"],
        ["example","酱汁怎么调？","明天就发教程！","明天整理成步骤发出来～"],
        ["example","能用空气炸锅吗？","当然可以！","可以的，记得留意上色"],
        ["example","没黄油怎么办？","换成橄榄油就行！","换成橄榄油也可以"],
      ].map(([kind,text,draft,finalText],i)=>({id:"practice"+i,at:now-(14-2*i)*86400000,account:a.id,handle:a.handle,platform:a.platform,kind,source:"you",text,draft,finalText,quote:draft?text:undefined}));
      return structuredClone({facts:[...extra,...facts],events:experiments[accountId]??[],research:research[accountId]??[],snapshots});
    }
    return structuredClone({facts,events:experiments[accountId]??[],research:research[accountId]??[],snapshots});
  },
  loop_correct_research: ({accountId,previous,text})=>{
    const records=research[accountId];
    const old=records?.find(r=>r.id===previous && r.status!=="superseded" && r.status!=="withdrawn");
    if(!old) throw Error("记录已更新，请刷新");
    old.status="superseded";
    const id=crypto.randomUUID();
    records.unshift({...old,id,previous,at:Date.now(),finding:text??old.finding,status:text?"corrected":"withdrawn",origin:text?"correct":"withdraw",
      ...(text ? {observedAt:Date.now(), sources:["本人纠正"], counter:"以本人本次纠正为准，业务结果仍待核对", next:"结合本次纠正重新判断"} : {})});
    return id;
  },
  loop_experiment: ({accountId,entry})=>{
    const list=experiments[accountId]??=[], id=crypto.randomUUID();
    const previous=list.find(x=>x.id===entry.previous);
    list.push({...previous,note:"",...entry,id,trial:entry.trial??id,at:Date.now()});
    if(previous&&memoryPolicy.experiments&&["keep","stop"].includes(entry.verdict)){
      const keep=entry.verdict==="keep";
      (learned[accountId]??=[]).unshift({id:"mem-"+id,createdAt:Date.now(),source:"data",kind:keep?"pattern":"lesson",
        text:"【"+(keep?"保留":"停止")+"】"+previous.title+" · "+previous.hypothesis+"。观察结果："+entry.note});
    }
    return id;
  },
  loop_confirm_plan: ({plan}) => {
    const message = handlers.loop_messages({threadId:plan.threadId}).find((m: any) => m.id === plan.messageId);
    if (!message?.action) throw Error("计划已移除");
    if (plan.cancel) { cancelledPlans.add(plan.messageId); return []; }
    if (message.action.cancelled) throw Error("计划已取消");
    if (message.action.done) return [];
    const steps = message.action.steps ?? [message.action];
    const refs = plan.steps.flatMap((s: any, i: number) => {
      if (plan.prior.includes(s.id)) return [];
      const args = {...steps[i], ...s, now: plan.extra && s.schedule.startsWith("at ")};
      const once = s.schedule === "manual";
      const id = once ? handlers.loop_run_skill_now(args) : handlers.loop_assign(args);
      return [{stepId:s.id,id,at:Date.now(),once}];
    });
    message.action.submissions=refs;
    completedActions.add(plan.messageId);
    return refs;
  },
  loop_action_done: (a:any) => { completedActions.add(a.messageId); },
  loop_messages: (a: any) => a.threadId.startsWith("demo-post-") ? [{id:a.threadId,role:"loop",text:"演示模式，未实际发布", at:Date.now(),action:null,meta:null}] : (a.threadId === "t3" ? mockT3().map((m) => (m.id === "m34" && mockErrands[1] ? { ...m, action: { ...m.action, errandId: mockErrands[1].id } } : m)) : a.threadId === "t2" ? [
    { id: "m5", role: "user", text: "按这个整理一份下周的发布计划", action: null, meta: { skills: ["写文档"], files: ["上周数据.csv"] }, at: now - 2 * H },
    { id: "m6", role: "loop", text: "# 下周发布计划\n\n这份计划按 @树语 上周的数据排，目标是把收藏率拉回 1.5 以上。\n\n## 安排\n\n| 日期 | 账号 | 主题 |\n|---|---|---|\n| 周二 | @树语 | 海边看云 |\n| 周四 | @小鹿的厨房 | **15 分钟早餐** |\n\n## 下一步\n\n1. 周一前准备 9 张图\n2. 用 `回评论` 保持每 2 小时一次\n\n来源：[小红书创作中心](https://creator.xiaohongshu.com)", action: null, meta: null, at: now - 2 * H + 9000 } ] : [
    { id: "m1", role: "user", text: "每 2 小时帮 @树语 回一下评论", action: null, meta: { mentions: ["@树语"] }, at: now - H },
    { id: "m2", role: "loop", text: "好。@树语 现在每条回复先给你看，近 30 天回了 41 条、成功 40 次。\n要我按每 2 小时一次来吗？", action: { kind: "assign", skillId: "xhs.reply_comments", accountId: "shuyu", schedule: "every 2h", page: null, label: "交给 Loop · 每 2 小时回评论" }, meta: null, at: now - H + 5000, steps: ["查看 @树语 的人设、记忆和数据"] },
    { id: "m2p", role: "user", text: "帮我把 @树语 运营起来", action: null, meta: { mentions: ["@树语"] }, at: now - H + 30000 },
    { id: "m2q", role: "loop", text: "判断：@树语 数据稳但互动少，先把日常节奏立起来，再补内容。\n\n1. **养号**（Loop 自动）：每天上午刷同类笔记\n2. **读数据**（Loop 自动）：每天早晚各一次\n3. **回评论**（Loop 自动，先给你看）：每 2 小时\n4. **发笔记**（要你配合）：你给图，我写文案，你确认再发\n\n两个会改变方案的问题：\n- 每天能花多少时间配合？（10 分钟 / 半小时 / 一小时）\n- 先涨粉还是先变现？", action: { kind: "plan", steps: [{ skillId: "xhs.warmup", accountId: "shuyu", schedule: "at 10:00" }, { skillId: "xhs.read_stats", accountId: "shuyu", schedule: "at 07:30,19:30" }, { skillId: "xhs.reply_comments", accountId: "shuyu", schedule: "every 2h" }], label: "照这个排上（3 件事）" }, meta: null, at: now - H + 35000, steps: ["查看 @树语 的人设、记忆和数据"] },
    { id: "m2r", role: "user", text: "@树语 最近哪条笔记最值得复刻？", action: null, meta: { mentions: ["@树语"] }, at: now - H + 40000 },
    { id: "m2s", role: "loop", text: "「杭州早餐店」最值得复刻：收藏 11，是「周末去海边」的两倍多，说明本地具体的店比泛泛的风景更吃香。", action: null, meta: null, at: now - H + 52000, steps: ["查看 @树语 的人设、记忆和数据"],
      thinking: { ms: 12000, timeline: [
        { t: "think", text: "用户想知道哪条值得复刻，得先看这个号最近笔记的数据，不能凭印象说。" },
        { t: "step", label: "查看 @树语 的人设、记忆和数据" },
        { t: "think", text: "两条笔记：早餐店 30 赞 11 收藏，海边 12 赞 5 收藏。收藏比赞更能说明「有用」，早餐店的收藏率也更高。\n结论：早餐店，理由用收藏说。" },
      ] } },
    { id: "m7", role: "user", text: "给 @树语 写一份人物背景补充到人设里", action: null, meta: { mentions: ["@树语"] }, at: now - H + 60000 },
    { id: "m8", role: "loop", text: "已写进 @树语 的人设（原来人物背景是空的，名字、性格、底线没动）。\n\n**要点**：28 岁，杭州，前幼师；周末带娃去海边、山里，随手拍不修图；回评论温和、不争辩。", action: null, meta: null, at: now - H + 80000,
      steps: ["查看 @树语 的人设、记忆和数据", "修改 @树语 的人设"],
      changes: mockChanges } ]),
  loop_chat: (a: any) => {
    (window as any).__lastChat = a;
    for (const k of mockSkills.filter(k => k.enabled && a.skills?.includes(k.id))) {
      const u = mockUsage[k.id] ??= sampleUsage();
      u.calls7d++; u.calls30d++; u.total++; u.lastUsedAt = Date.now(); u.idleDays = 0;
    }
    const mentioned=a.mentions?.filter((m:any)=>m.kind==="account")??[];
    const owner=mentioned.length===1 ? mentioned[0].id : undefined;
    const current=mockThreads.find(t=>t.id===a.threadId);
    const threadId = a.threadId && (!mentioned.length || owner===current?.memoryAccount) ? a.threadId : "preview-"+Date.now();
    if (a.modes && (!a.threadId || threadId === a.threadId)) mockModes.set(threadId, a.modes);
    const question = String(a.text).split("\n\n【关联资料")[0];
    if (threadId!==a.threadId) mockThreads.unshift({ id: threadId, memoryAccount:owner, title: question.slice(0, 16), sub: "演示", createdAt: Date.now(), lastAt: Date.now(), refs: [], projectId: a.projectId || undefined });
    const list = mockExtraMsgs[threadId] ??= [];
    list.push({id:"m"+ ++mockMsgId,role:"user",text:a.text,action:null,meta:{files:(a.files||[]).map((p:string)=>p.split(/[\\/]/).pop()),localFiles:a.files},at:Date.now()});
    const account=accounts.find(x=>question.includes(x.handle)) ?? accounts.find(x=>a.mentions?.some((m:any)=>m.kind==="account"&&m.id===x.id)) ?? accounts[1];
    const dailyStats = a.skills?.includes("xhs.read_stats") && question.match(/每天\s*(\d{2}:\d{2})/);
    const action=dailyStats ? {kind:"assign",skillId:"xhs.read_stats",accountId:account.id,
      schedule:"at "+dailyStats[1],label:"演示读数据安排"} : /回(复)?评论/.test(question) ? {kind:"assign",skillId:"xhs.reply_comments",accountId:account.id,
      schedule:question.includes("一次性")?"manual":"every 2h",label:"演示回复安排"} : null;
    const text=action ? "演示计划，请核对后再确认。" : "演示模式，未调用模型或操作手机。";
    const messageId="m"+ ++mockMsgId;
    const goal=question.match(/(?:运营目标|目标是|设置目标)[：: ]*(.+)/)?.[1];
    const changes=goal?[{kind:"goal_proposal",accountId:account.id,handle:account.handle,before:("goal" in account?account.goal:""),after:goal,label:"确认目标"}]:[];
    list.push({id:messageId,role:"loop",text,action,changes,at:Date.now()});
    const updated = mockThreads.find(t => t.id === threadId);
    if (updated) Object.assign(updated, { lastAt: Date.now(), sub: text, lastMessageId: messageId });
    return {threadId,messageId,text,action};
  },
  loop_resolve_goal:({messageId,index,accept})=>{
    const c=Object.values(mockExtraMsgs).flat().find((m:any)=>m.id===messageId)?.changes?.[index];
    if(c?.kind!=="goal_proposal") throw Error("提议已处理");
    const a=accounts.find(x=>x.id===c.accountId);
    if(accept&&a)Object.assign(a,{goal:c.after});
    c.kind=accept?"goal_confirmed":"goal_declined";
  },
  loop_chat_undo: (a: any) => { mockChanges = mockChanges.map((c, i) => (i === a.index ? { ...c, undone: true } : c)); return mockChanges[a.index].label; },
  loop_merge_threads: ({source,target}:{source:string;target:string})=>{
    const src=mockThreads.find(t=>t.id===source),dst=mockThreads.find(t=>t.id===target);
    if(!src||!dst||src===dst||src.memoryAccount!==dst.memoryAccount)throw Error("请选择同一记忆范围的其他话题");
    const tasks=[...mockErrands,...mockComputerTasks];
    if(tasks.some(t=>[source,target].includes(t.threadId)&&!["stopped","done","failed"].includes(t.status)))throw Error("话题中还有未完成的任务，请结束后再合并");
    mockExtraMsgs[target]=[...(mockExtraMsgs[target]??[]),...handlers.loop_messages({threadId:source})];
    tasks.filter(t=>t.threadId===source).forEach(t=>t.threadId=target);
    dst.refs=[...new Set([...dst.refs,...src.refs])];
    mockThreads=mockThreads.filter(t=>t.id!==source);
  },
  loop_delete_thread: (a: any) => { mockThreads = mockThreads.filter((t) => t.id !== a.threadId); return null; },
  // 思考: ?think=no / ?think=always / ?think=unknown try the other cases.
  loop_chat_thinking: () => {
    const k = new URLSearchParams(location.search).get("think");
    if (k === "no") return { support: "no", alwaysOn: false, levels: false, model: "uhub-optic-plus", protocol: "openai", reason: "试过了：当前对话模型 uhub-optic-plus 拿不到思考内容。可以在「设置 → 用哪个模型 → 对话」里换一个。" };
    if (k === "always") return { support: "yes", alwaysOn: true, levels: true, model: "deepseek-v4.1-flash-1017", protocol: "openai" };
    if (k === "unknown") return { support: "unknown", alwaysOn: false, levels: true, model: "my-gateway-alias", protocol: "openai" };
    return { support: "yes", alwaysOn: false, levels: true, model: "claude-haiku-5-5", protocol: "anthropic" };
  },
  loop_chat_skills: () => mockSkills.filter((k) => k.enabled).map(({ instructions, ...k }) => k),
  loop_skills_all: () => mockSkills.map(k => ({ ...k, usage: mockUsage[k.id] ?? sampleUsage() })),
  loop_skill_set_enabled: (a: any) => { const k = mockSkills.find((x) => x.id === a.id); if (k) k.enabled = a.enabled; return null; },
  loop_skill_delete: (a: any) => {
    if (!a.id.startsWith("user:")) throw "内置技能不能删除，可以在列表里把它关掉";
    delete mockUsage[a.id];
    mockSkills = mockSkills.filter((x) => x.id !== a.id); return null;
  },
  // Install: the text "bad" fails, "zip"/a path with .zip shows a pack of two, anything else one skill.
  loop_skill_install_preview: (a: any) => {
    const v = String(a.source.value);
    if (/bad/i.test(v)) throw "里面没有找到技能：需要一个带 SKILL.md 的文件夹，或一个开头写着 --- name / description --- 的 .md 文件";
    const mk0 = (id: string, name: string, icon: string) => ({ id, name, description: `${name}：示例技能`, icon, tools: [], files: 1, bytes: 900, scripts: [], exists: false });
    if (/plugin/i.test(v)) return {
      token: ["mock", "stage"].join("-"), skills: [mk0("loose", "游离的技能", "◇")], pluginExists: mockPlugins.some((x) => x.id === "kit-new"),
      plugin: { id: "kit-new", name: "kit-new", version: "0.1.0", description: "刚装上的示例插件：一个技能、一个 MCP、一个 hook", dir: "", skills: [{ id: "a", name: "示例技能", description: "演示" }],
        mcp: [{ name: "kit-new_db", commandLine: "npx -y @example/kit-new-server --data ~/kit" }], hooks: [{ id: "kit-new:Stop-1", event: "Stop", matcher: "", command: "echo done", timeout: 60, enabled: true, origin: "kit-new", approvedAt: null }],
        skippedHooks: 1, enabled: false, chat: true, errand: false, approvedAt: null, needsApproval: true },
      warnings: ["插件「kit-new」带了要在你电脑上运行的程序（1 个 MCP、1 个 hook）。装好后它们不会自动运行，要你在「插件」页看过命令、点允许才会启动。"],
    };
    const pack = /zip|github/i.test(v);
    const mk = (id: string, name: string, icon: string, scripts: string[] = []) => ({ id, name, description: `${name}：示例技能，用来演示安装预览`, icon, tools: [], files: 1 + scripts.length, bytes: 1800, scripts, exists: mockSkills.some((x) => x.id === `user:${id}`) });
    return {
      token: ["mock", "stage"].join("-"),
      skills: pack ? [mk("daily-report", "日报", "▤"), mk("topic-ideas", "选题灵感", "✧", ["run.sh"])] : [mk("my-skill", "我的技能", "◇")],
      warnings: pack ? ["「选题灵感」带了脚本（run.sh）。Loop 不会自动运行它们，只有你在对话里明确让它用时，模型才可能读到。"] : [],
    };
  },
  loop_skill_install_commit: (a: any) => {
    const names: Record<string, [string, string]> = { "daily-report": ["日报", "▤"], "topic-ideas": ["选题灵感", "✧"], "my-skill": ["我的技能", "◇"] };
    return a.ids.map((id: string) => {
      const [name, icon] = names[id] ?? [id, "◇"];
      mockSkills = mockSkills.filter((x) => x.id !== `user:${id}`);
      mockSkills.push({ id: `user:${id}`, name, description: `${name}：示例技能，用来演示安装预览`, icon, tools: [], source: "user", path: `/Users/me/.loop/skills/${id}/SKILL.md`, enabled: true, instructions: "（示例内容）" });
      return `user:${id}`;
    });
  },
  loop_skill_install_cancel: () => null,
  loop_mcp_list: () => ({ servers: mockMcp, always: mockAlways, harness: new URLSearchParams(location.search).get("harness") === "old" ? "ai-sdk" : "pi", path: "/opt/homebrew/bin:/usr/local/bin:/usr/bin" }),
  // Paste: a command line or JSON; the word "bad" fails.
  loop_mcp_parse: (a: any) => {
    const t = String(a.text).trim();
    if (!t) throw "先粘贴点内容";
    if (/bad/i.test(t)) throw "不是有效的 JSON";
    const base = { description: "", env: {}, cwd: "", url: "", headers: {}, enabled: true, chat: true, errand: false, approvedAt: null, tools: {} };
    if (t.startsWith("{")) return [
      { name: "github", server: { ...base, command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: "your-token-here" } } },
      { name: "docs", server: { ...base, command: "", args: [], url: "https://example.com/mcp", headers: { Authorization: "Bearer example" } } },
    ];
    const w = t.split(/\s+/);
    return [{ name: (w[w.length - 1].split("/").pop() ?? "mcp").replace(/^server-/, ""), server: { ...base, command: w[0], args: w.slice(1) } }];
  },
  loop_mcp_save: (a: any) => {
    const i = mockMcp.findIndex((x) => x.name === a.name);
    const old = i >= 0 ? mockMcp[i] : null;
    const keep = (m: Record<string, string>, o: Record<string, string> | undefined) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v === "••••••" ? (o?.[k] ?? "") : "••••••"]));
    const v = { ...a.server, name: a.name, env: keep(a.server.env, old?.env), headers: keep(a.server.headers, old?.headers),
      commandFound: !a.server.command || ["npx", "node", "bun"].includes(a.server.command), commandPath: a.server.command ? `/opt/homebrew/bin/${a.server.command}` : null,
      approvedAt: a.approve ? Date.now() : (old && old.command === a.server.command && JSON.stringify(old.args) === JSON.stringify(a.server.args) ? old.approvedAt : null) };
    if (i >= 0) mockMcp[i] = v; else mockMcp.push(v);
    return null;
  },
  loop_mcp_remove: (a: any) => { mockMcp = mockMcp.filter((x) => x.name !== a.name); return null; },
  loop_mcp_set_enabled: (a: any) => { const x = mockMcp.find((y) => y.name === a.name); if (x) x.enabled = a.enabled; return null; },
  loop_mcp_set_scope: (a: any) => { const x = mockMcp.find((y) => y.name === a.name); if (x) x[a.scope] = a.on; return null; },
  loop_mcp_approve: (a: any) => { const x = mockMcp.find((y) => y.name === a.name); if (x) x.approvedAt = Date.now(); return null; },
  loop_mcp_set_tool_level: (a: any) => { const x = mockMcp.find((y) => y.name === a.name); if (x) { if (a.level) x.tools[a.tool] = a.level; else delete x.tools[a.tool]; } return null; },
  loop_mcp_test: async (a: any) => {
    const x = mockMcp.find((y) => y.name === a.name);
    if (!x?.approvedAt) throw "还没有你的同意：先在这个 MCP 上点「允许运行」";
    await new Promise((r) => setTimeout(r, 400));
    if (!x.commandFound) return { ok: false, error: `找不到命令「${x.command}」：它没有装，或者不在 Loop 能找到的位置。可以改成完整路径（比如 /opt/homebrew/bin/${x.command}）` };
    const t = (name: string, description: string, serverLevel: string) => ({ name, title: "", description, serverLevel, level: x.tools[name] ?? serverLevel });
    return { ok: true, tools: [
      t("read_text_file", "Read the complete contents of a file as text", "read"), t("list_directory", "Get a detailed listing of files and directories", "read"),
      t("search_files", "Recursively search for files matching a pattern", "read"), t("create_directory", "Create a new directory", "write"),
      t("append_file", "Append content to the end of a file", "write"), t("write_file", "Create or overwrite a file", "exec"), t("edit_file", "Make line-based edits to a text file", "exec"),
    ] };
  },
  loop_mcp_restart: () => null,
  loop_ext_approve: (a: any) => { (window as any).__mockApproved = a; (window as any).__mockEmit?.("loop://approval", { id: a.id, closed: true }); return null; },
  loop_permission_remove: (a: any) => { mockAlways = mockAlways.filter((x) => !(x.server === a.server && x.tool === a.tool)); return null; },
  loop_audit_tail: () => mockAudit,
  loop_audit_clear: () => { mockAudit = []; return null; },
  // A fresh copy each time, as a real answer is (the same array would not re-render).
  loop_plugins_list: () => mockPlugins.map((p) => ({ ...p })),
  loop_plugin_install_commit: (a: any) => {
    const p = { id: "kit-new", name: "kit-new", version: "0.1.0", description: "刚装上的示例插件", dir: "/Users/me/.loop/plugins/kit-new", skills: [{ id: "a", name: "示例技能", description: "演示" }], mcp: [], hooks: [], skippedHooks: 0, enabled: true, chat: true, errand: false, approvedAt: Date.now(), needsApproval: false };
    if (mockPlugins.some((x) => x.id === p.id) && !a.overwrite) throw "已经装了同名插件「kit-new」。要覆盖请勾选「覆盖」";
    mockPlugins = mockPlugins.filter((x) => x.id !== p.id); mockPlugins.push(p); return p;
  },
  loop_plugin_set_enabled: (a: any) => { const p = mockPlugins.find((x) => x.id === a.id); if (p) p.enabled = a.enabled; return null; },
  loop_plugin_set_chat: (a: any) => { const p = mockPlugins.find((x) => x.id === a.id); if (p) p.chat = a.on; return null; },
  loop_plugin_set_errand: (a: any) => { const p = mockPlugins.find((x) => x.id === a.id); if (p) p.errand = a.on; return null; },
  loop_plugin_approve: (a: any) => { const p = mockPlugins.find((x) => x.id === a.id); if (p) { p.approvedAt = Date.now(); p.hooks.forEach((h: any) => { h.approvedAt = p.approvedAt; }); } return null; },
  loop_plugin_remove: (a: any) => { mockPlugins = mockPlugins.filter((x) => x.id !== a.id); return null; },
  loop_hooks_list: () => ({ hooks: mockHooks, pluginHooks: mockPlugins.filter((p) => p.enabled).flatMap((p) => p.hooks), events: ["PreToolUse", "PostToolUse", "UserPromptSubmit", "Stop", "SessionStart", "Notification"], harness: new URLSearchParams(location.search).get("harness") === "old" ? "ai-sdk" : "pi" }),
  loop_hook_save: (a: any) => {
    const h = a.hook;
    if (!h.command.trim()) throw "要填一条命令";
    if (h.matcher === "(") throw "「匹配的工具」不是有效的正则：unclosed group";
    const old = mockHooks.find((x) => x.id === h.id);
    const id = h.id || `hk_${mockHooks.length + 10}`;
    const v = { ...h, id, origin: "", approvedAt: a.approve ? Date.now() : old && old.command === h.command ? old.approvedAt : null };
    mockHooks = old ? mockHooks.map((x) => (x.id === id ? v : x)) : [...mockHooks, v];
    return id;
  },
  loop_hook_remove: (a: any) => { mockHooks = mockHooks.filter((x) => x.id !== a.id); return null; },
  loop_hook_set_enabled: (a: any) => { const h = mockHooks.find((x) => x.id === a.id); if (h) h.enabled = a.enabled; return null; },
  loop_hook_approve: (a: any) => { const h = mockHooks.find((x) => x.id === a.id); if (h) h.approvedAt = Date.now(); return null; },
  loop_import_scan: () => mockClaude,
  loop_import_commit: (a: any) => {
    const done: string[] = [], failed: any[] = [];
    for (const p of a.picks) { if (p.id === "everything") failed.push({ kind: p.kind, id: p.id, error: "名字只能用字母、数字、- 和 _（示例：失败也会逐项报告）" }); else done.push(`${p.kind}:${p.id}`); }
    const key: Record<string, string> = { skill: "skills", mcp: "mcp", hook: "hooks", plugin: "plugins" };
    for (const d of done) { const [k, id] = d.split(":"); const it = mockClaude[key[k]].find((x: any) => x.id === id); if (it) it.exists = true; }
    return { done, failed };
  },
  loop_rename_phone: (a: any) => { const p = phones.find((x: any) => x.id === a.phoneId); if (!a.name.trim()) throw "手机名称不能为空"; if (p) p.name = a.name; return null; },
  loop_rename_account: (a: any) => { const x = accounts.find((y: any) => y.id === a.accountId); if (x) x.handle = a.handle; return null; },
  loop_set_account_goal: ({accountId, goal}) => setAccountGoal(accountId, goal),
  loop_set_persona: (a: any) => {
    const x = accounts.find((y: any) => y.id === a.accountId);
    if (!x) return null;
    const personaId = x.personaId === "dev" ? "p_"+x.id : x.personaId;
    personas[personaId] = { voice:a.voice, rules:a.rules, bio:a.bio };
    if (a.goal != null) setAccountGoal(x.id, a.goal);
    accounts.forEach((y: any) => { if (y.personaId === personaId) { y.personaName = a.name; } });
    x.personaId = personaId; x.personaName = a.name;
    return null;
  },
  loop_change_persona_links: ({ accountId, personaId, changes }: {accountId:string;personaId:string;changes:[string,string][]}) => {
    const source = accounts.find(x => x.id === accountId && x.personaId === personaId);
    if (!source) throw "人设已变化，请刷新后重试";
    const updates = changes.map(([id, previous]) => {
      const account = accounts.find(x => x.id === id && x.personaId === previous);
      if (!account) throw "账号或人设已变化，请重新选择";
      return { account, detach: previous === personaId };
    });
    for (const { account, detach } of updates) {
      account.personaId = detach ? crypto.randomUUID() : personaId;
      account.personaName = source.personaName;
      if (detach) personas[account.personaId] = { ...personas[personaId] };
    }
    return null;
  },
  loop_assign_persona: (a: any) => {
    const x = accounts.find((y: any) => y.id === a.accountId);
    const source = accounts.find((y: any) => y.personaId === a.personaId);
    if (x && source) { x.personaId = source.personaId; x.personaName = source.personaName; }
    return null;
  },
  loop_set_publish_zone: ({accountId, country, zone}) => {
    const account = accounts.find(a => a.id === accountId);
    if (!account) throw Error("找不到账号");
    Object.assign(account, {country: country || null, publishZone: zone || null});
  },
  loop_set_account_topic: (a: any) => { const x = accounts.find((y: any) => y.id === a.accountId); if (x) x.topic = String(a.topic ?? "").trim(); return null; },
  loop_footprint: (a: any) => (a.kind === "phone"
    ? { accounts: accounts.filter((x: any) => x.phoneId === a.id).map((x: any) => x.handle), runs: 126, snapshots: 28, memories: 9, contents: 4, busy: false }
    : { accounts: [accounts.find((x: any) => x.id === a.id)?.handle ?? "?"], runs: 63, snapshots: 14, memories: 6, contents: 2, busy: false }),
  loop_remove_phone: (a: any) => { const i = phones.findIndex((x: any) => x.id === a.phoneId); if (i >= 0) phones.splice(i, 1); return null; },
  loop_phone_info: (a: any) => ({
    brand: "OPPO", model: "PFTM20", marketName: a.phoneId === "A" ? "OPPO A57 5G" : "Redmi K70", android: "14", sdk: 34, rom: "PFTM20_14.0.0.2400(CN01)", locale: "zh-CN",
    timezone: "Asia/Shanghai", carrier: a.phoneId === "A" ? "" : "中国移动", battery: 86, charging: true, storageTotal: 241916936192, storageFree: 213352579072, screen: "720x1612", network: "wifi",
    proxy: a.phoneId === "B" ? "192.168.9.2:7890" : "", localIp: "192.168.9.30", wifiName: "callfans-FG",
    apps: [
      { package: "com.xingin.xhs", name: "小红书", region: "cn", version: a.phoneId==="A"?"8.64.0":"8.63.1", skills: ["回评论", "读数据", "发布", "养号", "晨检"], verifiedRange: ">=8.0", verified: true },
      { package: "com.tencent.mm", name: "微信", region: "cn", version: "8.0.80", skills: [], verifiedRange: "", verified: null } ] }),
  loop_stop_diagnosis: ({ requestId }: { requestId: string }) => { diagnosing.delete(requestId); },
  loop_app_knowledge: (a: { package: string; version: string; phoneId: string; accountId?: string }) => {
    if (q0.has("knowledgeError")) throw "应用知识读取失败";
    const scope = [a.phoneId, a.package, a.accountId].join("-");
    const verified = verifiedAbilities.has(scope);
    const base = { scope, app: a.package, version: a.version };
    const checked = searchDemos.get(scope);
    const demo = checked === undefined ? [] : [{ id: "fix.demo.mock", version: "demo1", name: "打开搜索入口", steps: 1,
      source: q0.has("exploreDone") ? "exploration" : "demonstration", trial: "fix.demo.mock", verified: !!checked, verifiedAt: checked || null, verifiedApp: checked ? a.version : null }];
    if (a.accountId || q0.has("emptyKnowledge")) return { ...base, pages: 0, paths: 0, profiles: 0, attempts: 0, independent: 0, covered: 0, templates: 0, skills: demo };
    const recent = a.package === "com.xingin.xhs" ? { eligible: 12, completed: 3, tasks: [
      { name:"搜索并查看结果", tasks:6, passed:5, independent:2 }, { name:"整理笔记列表", tasks:2, passed:1, independent:0 },
      { name:"读取个人数据", tasks:2, passed:2, independent:1 }, { name:"读取笔记评论", tasks:0, passed:0, independent:0 },
    ] } : undefined;
    return { ...base, recent, pages: 7, paths: 5, profiles: 4, attempts: 8, independent: 6, covered: 2, templates: 3, skills: [
      ...demo,
      { id: "fix.1", version: "v3", name: "设置", steps: 1, source: "local", trial: "demo", verified,
        verifiedAt: verified ? Date.now() : now - 2 * H, verifiedApp: verified ? a.version : "8.60.0" },
      { id: "shared", version: "v1", name: "进入搜索页", steps: 1, source: "public", trial: null, verified: true, verifiedAt: now-H, verifiedApp: a.version },
    ] };
  },
  loop_verify_navigation: async ({ request }: { request: { requestId: string; scope: string; trial: {skillId:string} } }) => {
    if (q0.has("busyTrial")) throw "手机正在使用，请先交还手机或等待任务完成";
    diagnosing.add(request.requestId);
    await new Promise(resolve => setTimeout(resolve, 1300));
    if (!diagnosing.delete(request.requestId)) return "复验已停止，请核对当前页面";
    if (request.trial.skillId === "fix.demo.mock") searchDemos.set(request.scope, Date.now());
    else verifiedAbilities.add(request.scope);
    return "复验通过，已更新验证版本";
  },
  loop_watch_app: async ({ requestId, spec }: { requestId: string; spec: import("./api").WatchSpec }) => {
    if (q0.has("offlineDiagnosis")) throw "手机已断开";
    diagnosing.add(requestId);
    const sample = [{ kind: "added", text: "下载 30%" }, { kind: "changed", text: "下载完成", previous: "下载 30%" }, { kind: "removed", text: "下载完成" }];
    let frames = 0;
    let matched = false;
    while (frames * spec.intervalMs < spec.durationMs) {
      if (!diagnosing.has(requestId)) throw "监测已停止";
      const delta = sample[frames++];
      if (delta) (window as any).__mockEmit?.("loop://watch/" + requestId, [{ ...delta, atMs: Date.now() }]);
      if (delta && delta.kind !== "removed" && delta.text === spec.until) { matched = true; break; }
      await new Promise(resolve => setTimeout(resolve, Math.min(spec.intervalMs, spec.durationMs - (frames - 1) * spec.intervalMs)));
    }
    diagnosing.delete(requestId);
    return { frames, matched, changes: Math.min(frames, sample.length) };
  },
  loop_diagnose_app: async ({ requestId }: { requestId: string }) => {
    diagnosing.add(requestId);
    await new Promise(resolve => setTimeout(resolve, q0.has("slowDiagnosis") ? 6000 : 700));
    if (!diagnosing.delete(requestId)) throw "诊断已停止";
    if (q0.has("offlineDiagnosis")) throw "手机已离线，请重新连接";
    return [
      { key: "process", title: "应用进程", status: "ok", detail: "主进程运行中", fix: [] },
      { key: "exits", title: "退出记录", status: "warn", detail: "最近 10 次退出中，崩溃 1 次，应用无响应 0 次", fix: ["检查应用更新后重试"] },
      { key: "memory", title: "应用内存", status: "ok", detail: "PSS 256.0 MiB", fix: [] },
      { key: "cpu", title: "CPU 使用率", status: "skip", detail: "未取得数据", fix: [] },
    ];
  },
  loop_device_health: ({phoneId,action,app}:any) => {
    const d=testHealth.get(phoneId)??{paused:false,apps:new Set<string>()};
    if(action==="pause")d.paused=true;
    if(action==="retry")d.paused=false;
    if(action==="watch")d.apps.add(app);
    if(action==="unwatch")d.apps.delete(app);
    testHealth.set(phoneId,d);
    const lost = new URLSearchParams(location.search).get("lost")===phoneId;
    return {connection:{state:d.paused?"paused":lost?"offline":"online",paused:d.paused,reason:d.paused?"已主动暂停，等待你恢复连接":lost?"请检查网络":"",failures:lost?2:0,checkedAt:Date.now(),lastSeen:Date.now()-60000},
      jobs:[],login:[],sources:[...d.apps].map(app=>({app,business:true,available:true,at:Date.now()})),measured:Date.now(),storageFree:18790481920,storageTotal:68719476736};
  },
  loop_device_events: () => ({items:[],more:false,missed:false,next:0}),
  loop_review_submit: () => {},
  loop_diagnose: async (a: any) => {
    await new Promise((r) => setTimeout(r, 900));
    const ok = (key: string, title: string, detail: string) => ({ key, title, status: "ok", detail, fix: [] });
    const md = mockDevs.find((d) => d.serial === a.serial);
    if (md?.state === "unauthorized") return [ok("adb", "电脑上的 adb", "Android Debug Bridge version 1.0.41"), { key: "state", title: "手机还没授权这台电脑", status: "fail", detail: "手机上应该弹出了「允许 USB 调试吗？」", fix: ["解锁手机，在弹窗里勾选「一律允许使用这台计算机进行调试」，点「允许」", "没看到弹窗：开发者选项 →「撤销 USB 调试授权」，拔掉 USB 线再插上"] }];
    if (!a.serial) {
      if (adbSt.phase !== "found") return [{ key: "adb", title: "电脑上的 adb", status: "fail", detail: "没有找到 adb", fix: ["打开「设置 → adb」，点「检查」或「自动安装」", "装好后回到这里再点一次「开始排查」"] }];
      const un = mockDevs.filter((d) => d.state === "unauthorized").length, off = mockDevs.filter((d) => d.state === "offline").length, on = mockDevs.filter((d) => d.online).length;
      const detail = mockDevs.length ? [on && `${on} 部已连上`, un && `${un} 部等你在手机上点「允许」`, off && `${off} 部离线`].filter(Boolean).join(" · ") : "adb 没有看到任何手机";
      return [ok("adb", "电脑上的 adb", "Android Debug Bridge version 1.0.41"),
        un ? { key: "devices", title: "手机还没授权这台电脑", status: "fail", detail, fix: ["解锁手机，在「允许 USB 调试吗？」弹窗里勾选「一律允许使用这台计算机进行调试」，点「允许」", "没看到弹窗：开发者选项 →「撤销 USB 调试授权」，拔掉 USB 线再插上"] }
        : on ? ok("devices", "adb 看到的手机", detail)
        : { key: "devices", title: "还没看到手机", status: "fail", detail, fix: ["手机「设置 → 关于手机」连续点「版本号」7 次，打开开发者选项，再打开「USB 调试」", "用能传数据的线（不是只能充电的线）直接插电脑，别用扩展坞；USB 连接方式选「传输文件」", "插上后看手机有没有弹出「允许 USB 调试吗？」，点「允许」"] }];
    }
    return [ok("adb", "电脑上的 adb", "Android Debug Bridge version 1.0.41"), ok("state", "手机已连上", `${a.serial} · 已授权`), ok("system", "手机型号", "OPPO PFTM20 · Android 14"),
      { key: "dup", title: "这部手机同时有多条连接", status: "warn", detail: "也连在 JVHYDIKFS8INIBCY", fix: ["同一部手机只在 Loop 里添加一次（USB 或无线选一个），多余的在「手机 → 设备」里移除"] },
      ok("mirror", "手机画面", "投屏服务已启动 · 568×1280"),
      { key: "input", title: "电脑点不了手机", status: "fail", detail: "手机拒绝了电脑发来的点按（系统安全限制）", fix: ["OPPO / 一加 / 真我：开发者选项拉到最底部 →「禁止权限监控」打开", "改完拔插一次 USB 线，再点「开始排查」"] }];
  },
  loop_reboot_phone: () => null,
  loop_pair_pending: () => [],
  loop_paired_devices: () => [],
  mobile_files: (a:any)=>a.op==="list"?[]:a.op==="library"?[{key:"demo",name:"photo.jpg",modified:1700000000,size:5,duration:0,video:false}]:null,
  loop_exchange_mobile: (a:any)=>{
    const d=a.data;
    if(a.op==="list")return Object.values(mockExchange);
    if(a.op==="access")return {filesOnly:false};
    if(a.op==="shareRequests")return [];
    if(a.op==="shareOffer"||a.op==="shareStop"||a.op==="shareStart"){(window as any).__albumAction=a;return null}
    if(a.op==="begin"||a.op==="offer"){
      const id=d.token;
      return mockExchange[id]??={id,name:d.name,size:d.size,done:0,outgoing:false,status:a.op==="offer"?"available":"running"};
    }
    const j=mockExchange[d.id];
    if(a.op==="thumbnail")return mockPoster(j.name);
    if(a.op==="append"){
      (window as any).__uploadDigest=d.digest;
      j.done+=atob(d.data).length;
      if(j.done>=j.size)j.status="done";
    }else if(a.op==="cancel")j.status="cancelled";
    return j;
  },
  loop_chat_upload: (a:any)=>handlers.loop_chat(a),
  loop_exchange: (a:any) => a.op==="online"?[]:a.op==="thumbnail"?mockPoster(a.data.path):a.op==="list"?[]:a.op==="open"?{id:"preview",url:"",expires:Date.now()+600000,svg:"<svg xmlns='http://www.w3.org/2000/svg' width='200' height='200'><text x='10' y='90'>预览环境不开放局域网</text></svg>"}:null,
  loop_login_apps: ({phoneId}: {phoneId:string}) => [
    { package: "com.xingin.xhs", name: "小红书" }, { package: "com.tencent.mm", name: "微信" },
    { package: "com.tencent.mobileqq", name: "QQ" }, { package: "org.example.community", name: "" },
    ...(phoneId === "A" ? [{ package: "com.coolapk.market", name: "酷安" }] : []),
  ],
  loop_social_app: ({phoneId, platform, action}: {phoneId:string; platform:string; action:string}) => {
    const key = phoneId + ":" + platform;
    if (action === "store") {
      if (q0.has("noStore")) throw "无法打开商店";
      mockInstalls.set(key, Date.now() + 2200);
    }
    return action !== "check" || ["xhs","channels","wechat","qq","app:org.example.community"].includes(platform) ||
      (phoneId === "A" && platform === "app:com.coolapk.market") ||
      (mockInstalls.get(key) ?? Infinity) <= Date.now();
  },
  loop_phone_apps: async () => { await new Promise((r) => setTimeout(r, 500)); return [
    { package: "com.xingin.xhs", name: "小红书", version: "8.63.1" }, { package: "com.tencent.mm", name: "微信", version: "8.0.80" },
    { package: "com.github.metacubex.clash.meta", name: "Clash Meta", version: "2.11.2" }, { package: "com.example.tool", name: "", version: "1.0" } ]; },
  loop_install_apk: async (a: any) => { await new Promise((r) => setTimeout(r, 1500)); if (a.path.includes("bad")) throw "手机上已有签名不同的同名 App：先卸载它再装"; return "Success"; },
  loop_uninstall_app: () => null,
  loop_set_phone_proxy: (a: any) => (a.host ? `${a.host}:${a.port}` : ""),
  loop_phone_power: () => null,
  loop_save_text: (a: any) => a.path,
  loop_save_docx: (a: any) => a.path,
  loop_billing: () => {
    const day0 = new Date(); day0.setHours(0, 0, 0, 0);
    const daily = Array.from({ length: 30 }, (_, i) => ({ start: day0.getTime() - (29 - i) * 86400000, costCny: i < 6 ? 0 : +(0.4 + Math.sin(i / 3) * 0.25 + (i === 29 ? 0.9 : 0)).toFixed(3), calls: 40 + i * 3 }));
    const row = (key: string, label: string, calls: number, cost: number, ms: number) => ({ key, label, calls, tokensIn: calls * 1800, tokensOut: calls * 220, costCny: cost, ms });
    return { completed:{"xhs.reply_comments":40,"xhs.read_stats":30,"xhs.warmup":12}, monthStart: day0.getTime() - 19 * 86400000, monthDays: 30, month: row("", "", 1863, 12.84, 3_100_000), today: row("", "", 132, 1.62, 240_000), lastMonth: row("", "", 2410, 15.3, 0), projectedCny: 20.27,
      byCap: [row("locate", "看懂屏幕 · 找按钮、App 改版后自动适应", 920, 5.31, 1_800_000), row("reply", "写回复 · 回评论", 760, 3.02, 900_000), row("chat", "对话", 41, 2.9, 300_000), row("caption", "写文案 · 发布", 12, 1.61, 100_000)],
      byAccount: [row("shuyu", "@树语", 980, 6.1, 0), row("a2", "@小鹿的厨房", 702, 3.8, 0), row("", "对话和其他（不属于某个号）", 41, 2.9, 0)],
      byModel: [row("uhub-optic-plus", "uhub-optic-plus", 920, 5.31, 0), row("uhub-muse-lite", "uhub-muse-lite", 760, 3.02, 0), row("claude-sonnet-5-5", "claude-sonnet-5-5", 53, 4.51, 0)],
      daily, budget: { monthlyCny: 30, accountDailyCny: 2, alertRatio: 1.5 }, anomaly: 1.9, cappedAccounts: [],
      cloudPhones: [{ id: "vmaos:P6B5", name: "铭铭", region: "cn", code: "P6B55QXQ6Q05", endsAt: Date.now() + 5 * 3600000, sessions: 2 }] };
  },
  loop_set_budget: () => null,
  loop_me: () => ({ ...mockAccount.__acct }),
  loop_account_documents: () => ({ termsVersion: "2026-10-01", privacyVersion: "2026-10-01" }),
  loop_register_start: () => ({ challengeId: "c1", channel: "phone", maskedIdentifier: "138****8000", resendAfterSeconds: 60 }),
  loop_register_complete: ({code, displayName}) => {
    if (code !== "123456") throw "验证码无效";
    if (q0.has("registrationLoginError")) return {loginError:"暂时无法连接登录服务"};
    return setMockAccount({ ...signedIn, displayName:displayName || signedIn.displayName });
  },
  loop_login: ({password}) => {
    if (password !== "Loop!2026abc") throw "用户名或密码无效。";
    return setMockAccount(q0.has("keyError") ? { ...signedIn, key:"error" } : signedIn);
  },
  loop_account_key: () => {
    const state = { ...mockAccount.__acct, key:"ok", keyError:null };
    setMockAccount(state);
    return state;
  },
  loop_logout: () => { setMockAccount(signedOut); },
  loop_credits: () => ({ totalMicro: 3_420_000, giftMicro: 3_000_000, purchaseMicro: 420_000, expiringSoonMicro: 0 }),
  loop_credit_ledger: () => [
    { entryId: "e1", amountMicro: -12000, direction: "debit", kind: "consume", reason: "claude-sonnet-5-5 · 1 次", occurredAt: new Date(Date.now() - 600000).toISOString(), appId: "loop" },
    { entryId: "e2", amountMicro: 3_000_000, direction: "credit", kind: "grant", reason: "注册赠送", occurredAt: new Date(Date.now() - 86400000).toISOString(), appId: "loop" } ],
  loop_checkin_enabled: () => (window as any).__checkinOff ? false : true,
  loop_checkin: () => ({ status: "granted", amountMicro: 500_000 }),
  loop_recharge_options: () => ({ skus: [{ code: "CREDIT_30", credits: 30, amountYuan: 30 }, { code: "CREDIT_100", credits: 100, amountYuan: 100 }, { code: "CREDIT_500", credits: 500, amountYuan: 500 }, { code: "CREDIT_1000", credits: 1000, amountYuan: 1000 }],
    channels: { mode: "live", channels: [{ channel: "huifu", enabled: true, mode: "live" }, { channel: "mock", enabled: true, mode: "mock" }] } }),
  loop_recharge: (a: any) => ({ order: { id: "o1", outTradeNo: "R2026112001", credits: a.credits, amountYuan: a.credits, channel: a.channel, status: "pending", expiresAt: "", paidAt: null, createdAt: new Date().toISOString() }, pay: { codeUrl: "https://qr.alipay.com/x" },
    qrSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21 21"><rect width="21" height="21" fill="#fff"/><path d="M1 1h7v7H1zM13 1h7v7h-7zM1 13h7v7H1zM10 10h2v2h-2z" fill="#000"/></svg>' }),
  loop_recharge_order: () => ({ id: "o1", outTradeNo: "R2026112001", credits: 100, amountYuan: 100, channel: "huifu", status: "pending", expiresAt: "", paidAt: null, createdAt: new Date().toISOString() }),
  loop_recharge_close: () => null,
  loop_recharge_orders: () => [],

  // 示范: labels the gesture like the real recorder would (no phone to read here).
  loop_teach_start: (a: any) => {
    mockTaken.add(a.phoneId);
    teach = { phoneId: a.phoneId, serial: phones.find((p) => p.id === a.phoneId)?.serial ?? null,
      startPackage: a.expectedApp ?? "com.xingin.xhs", scope: a.expectedApp && [a.phoneId, a.expectedApp, a.accountId].join("-"), steps: [], ready: true };
    if (a.expectedApp === "com.xingin.xhs" && q0.has("searchDemo")) {
      teach.steps.push({ kind: "tap", label: "点「搜索」", intent: "「搜索」", sure: true });
      teach.searchCandidate = true;
    }
    return teach;
  },
  loop_teach_search: () => {
    if (!teach.searchCandidate || q0.has("searchMismatch")) throw "请从唯一搜索入口进入空白搜索框后再保存";
    if (!searchDemos.has(teach.scope)) searchDemos.set(teach.scope, 0);
    teach = { phoneId: null, serial: null, startPackage: null, steps: [], ready: false };
  },
  loop_teach_event: (a: any) => {
    if (!teach.phoneId) throw "没有在示范";
    const e = a.event, last = teach.steps[teach.steps.length - 1];
    const NAMES = ["首页", "发现", "消息", "我", "搜索", "关注", "发布"];
    if (e.t === "text" && last?.kind === "input") { last.text += e.text; last.label = `输入「${last.text}」`; }
    else if (e.t === "key" && e.key === "backspace") { if (last?.kind === "input") { last.text = last.text.slice(0, -1); last.label = `输入「${last.text}」`; } }
    else if (e.t === "text") teach.steps.push({ kind: "input", label: `输入「${e.text}」`, intent: "正在输入的输入框", text: e.text, sure: true });
    else if (e.t === "key") teach.steps.push({ kind: e.key === "back" || e.key === "home" ? e.key : "note", label: { back: "返回", home: "回到桌面" }[e.key as string] ?? `按了「${e.key}」（脚本暂不支持，运行时会跳过）`, intent: "", sure: e.key === "back" || e.key === "home" });
    else if (e.t === "swipe") teach.steps.push({ kind: "swipe", label: e.y2 < e.y1 ? "往上滑（看更多）" : "往下滑", intent: "", sure: true });
    else { const n = NAMES[Math.floor(e.x * 7) % 7]; const sure = e.y > 0.1; teach.steps.push({ kind: e.long ? "long" : "tap", label: sure ? `${e.long ? "长按" : "点"}「${n}」` : "点屏幕右上方的位置", intent: `「${n}」`, sure }); }
    teach.searchCandidate = !!teach.scope && ["com.xingin.xhs", "com.ss.android.ugc.aweme"].includes(teach.startPackage)
      && teach.steps.length === 1 && teach.steps[0].label === "点「搜索」";
    return { ...teach, steps: [...teach.steps] };
  },
  loop_teach_undo: () => { teach.steps.pop(); teach.searchCandidate = false; return { ...teach }; },
  loop_teach_state: () => teach,
  loop_teach_finish: (a: any) => `# ${a.title || "我示范的流程"}：你示范的，${teach.steps.length} 步。\nid: mine.tdemo\ntitle: ${a.title || "我示范的流程"}\napp: com.xingin.xhs\nversion: 1\nsteps:\n  - launch: { fresh: true }\n${teach.steps.map((s: any) => s.kind === "input" ? `  - input: { text: ${JSON.stringify(s.text)} }` : s.kind === "swipe" ? "  - swipe: { dir: up, ratio: 0.5 }" : s.kind === "back" ? "  - back" : `  - tap: { sel: { text: ${s.intent.slice(1, -1)} }, intent: ${s.intent}, timeout: 10s }${s.sure ? "" : "  # 不确定：运行时可能要靠视觉兜底"}`).join("\n")}\n  - finish: {}\n`,
  loop_teach_save: () => { teach = { phoneId: null, serial: null, startPackage: null, steps: [], ready: false }; return "mine.tdemo"; },
  loop_teach_cancel: () => { teach = { phoneId: null, serial: null, startPackage: null, steps: [], ready: false }; return null; },
  loop_audio: (a: any) => { (window as any).__audio = a.serial; return null; },
  loop_audio_state: () => ({ serial: (window as any).__audio ?? null, error: null }),
  loop_phone_speech: async ({ serial, requestId }: { serial: string; requestId: string }) => {
    if (q0.has("noSpeech")) throw "未找到本地 SenseVoice 模型，请将模型和词表放入设置目录的 asr 文件夹";
    diagnosing.add(requestId);
    const emit = (data: unknown) => (window as any).__mockEmit?.("loop://speech/" + requestId, data);
    emit("ready");
    const sample = ["我们今天来看一款新产品。", "这款产品明天开始发货。", "商品详情可以查看页面下方。"];
    while (diagnosing.has(requestId) && serial === (window as any).__audio) {
      const text = sample.shift();
      if (text) emit({ text, startMs: Date.now() - 2000, endMs: Date.now() });
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    diagnosing.delete(requestId);
  },
  loop_routines: () => ({
    rows:accounts.map(a=>{
      const p=board.plans.find(p=>p.accountId===a.id);
      return {id:a.id,phone:a.phoneId,platform:a.platform,handle:a.handle,topic:a.topic??"",goal:("goal" in a ? a.goal : "")??"",status:a.status,
        jobs:mockJobs.filter(j=>j.accountId===a.id && /^(xhs\.(warmup|reply_comments|read_stats|morning_check)|sma\.xhs|\w+\.profile_sync)/.test(j.skillId))
          .map(j=>({id:j.id,skill:j.skillId,schedule:j.schedule,enabled:j.enabled,trust:j.trust,params:j.params??{}})),
        review:p?{enabled:p.enabled,revision:p.revision,hours:p.hours,collect:p.collect,reason:p.reason,sunday:p.hours===168}:null,
        hold:routineHolds.get(a.id)??{jobs:[],review:null,until:null}};
    }), activity:[0,1,2,3].map(day=>["shuyu",at(20)-day*24*H-24*H])
  }),
  loop_apply_routines: ({changes}:{changes:import("./routines/model").Change[]})=>{
    for(const {before,edits,mode,until} of changes){
      const hold=structuredClone(before.hold);
      for(const e of edits){
        if(e.skill==="review"){
          const prev=board.plans.find(p=>p.accountId===before.id);
          const revision=(prev?.revision??0)+1;
          const plan={...prev,accountId:before.id,enabled:e.enabled,hours:+e.schedule,revision,collect:prev?.collect??false,goal:prev?.goal??before.goal??"",focus:prev?.focus??"engagement",nextAt:Date.now()+(+e.schedule)*H,reason:e.enabled?"":"日常托管暂停"};
          board.plans=[...board.plans.filter(p=>p.accountId!==before.id),plan as Board["plans"][number]];
          hold.review=mode==="pause"?revision:null;
          continue;
        }
        let j=mockJobs.find(x=>x.accountId===before.id && x.skillId===e.skill);
        if(!j){j={id:crypto.randomUUID(),skillId:e.skill,phoneId:before.phone,handle:before.handle,accountId:before.id,trust:e.skill.includes("reply")?"confirm":"auto",runs30d:0,ok30d:0,params:{}};mockJobs.push(j);}
        if(e.seconds)j.params.run_seconds=e.seconds;
        if(e.topics)j.params.topics=e.topics;
        if(e.count)j.params[e.skill.endsWith("read_stats")?"notes":"limit"]=e.count;
        Object.assign(j,{enabled:e.enabled,schedule:e.schedule,nextAt:null});
        hold.jobs=hold.jobs.filter(x=>x.id!==j.id);
        if(mode==="pause"||mode==="week") hold.jobs.push({id:j.id,skill:j.skillId,enabled:false,schedule:j.schedule,trust:j.trust,params:j.params});
      }
      hold.until=until??null;
      routineHolds.set(before.id,hold);
    }
    (window as any).__mockEmit?.("loop://changed",null);
  },
  loop_assigned: (a: any) => {
    const keep = (x: any) => (!a.accountId || x.accountId === a.accountId) && (!a.phoneId || x.phoneId === a.phoneId);
    const oneOffs = mockErrands.filter(keep).map(({id,threadId,phoneId,goal,status,createdAt,question}) => ({
      id,threadId,phoneId,title:goal,status,createdAt,accountId:null,
      question: ["asking","need_you"].includes(status) && ["ask","need_you"].includes(question?.kind) ? question.text : null,
    }));
    return { oneOffs, jobs: mockJobs.filter(keep), upcoming: mockRuns.filter(keep), paused: mockPaused.filter((p) => !a.accountId || p.id === a.accountId) };
  },
  loop_hold_run: (a: any) => { mockRuns = mockRuns.map((r) => (r.id === a.runId ? { ...r, held: a.held, blocked: a.held ? "你暂停了" : null } : r)); return null; },
  loop_cancel_run: (a: any) => { const r = mockRuns.find((x) => x.id === a.runId); if (r?.status === "running") throw "正在做，取消不了：等它做完，或者接管这部手机"; mockRuns = mockRuns.filter((x) => x.id !== a.runId); return null; },
  loop_delay_run: (a: any) => { mockRuns = mockRuns.map((r) => (r.id === a.runId ? { ...r, plannedAt: a.at, held: false, blocked: null } : r)); return null; },
  loop_plan_run: (a: any) => { const acc = accounts.find((x: any) => x.id === a.accountId); mockRuns = [...mockRuns, { id: `rp${Date.now()}`, jobId: null, accountId: a.accountId, handle: acc?.handle ?? "", phoneId: acc?.phoneId ?? "A", skillId: a.skillId, status: "queued", held: false, manual: a.at <= Date.now() + 60000, plannedAt: a.at, startedAt: null, blocked: null }]; return mockRuns[mockRuns.length-1].id; },
  loop_set_reply_rules: ({jobId,rules}) => { mockJobs=mockJobs.map(j=>j.id===jobId?{...j,replyRules:rules}:j); },
  loop_set_trust: ({jobId,trust}) => { mockJobs=mockJobs.map(j=>j.id===jobId?{...j,trust}:j); },
  loop_set_job_enabled: (a: any) => { mockJobs = mockJobs.map((j) => (j.id === a.jobId ? { ...j, enabled: a.enabled } : j)); return null; },
  loop_set_job_schedule: (a: any) => { if (!/^(manual|every \d+[mh]|at [\d:,]+)( jitter \d+m)?$/.test(a.schedule)) throw "节奏写得不对"; mockJobs = mockJobs.map((j) => (j.id === a.jobId ? { ...j, schedule: a.schedule } : j)); return null; },
  loop_delete_job: (a: any) => { mockJobs = mockJobs.filter((j) => j.id !== a.jobId); return null; },
  loop_resume_account: (a: any) => { mockPaused = mockPaused.filter((p) => p.id !== a.accountId); mockRuns = mockRuns.map((r) => (r.accountId === a.accountId && r.blocked?.startsWith("账号已暂停") ? { ...r, blocked: null } : r)); return null; },
  loop_diagnostic: ({input})=>{
    const {op,data}=input;
    if(op==="discover")return [{address:"192.168.1.100:17323",pin:"sample"}];
    if(op==="pair"){
      if(data.invite!=="LD1.sample.demo")throw Error("示例配对码无效");
      diagnosticGrant={address:data.address,alias:data.alias,policy:data.policy,expires:Date.now()+data.days*86400000,since:Date.now()-data.history*60000};
      diagnosticHistory.unshift({at:Date.now(),note:"示例设备已授权"});
    }
    if(op==="revoke"){diagnosticGrant=null;diagnosticHistory.unshift({at:Date.now(),note:"已解除授权"})}
    if(op==="export")return {cancelled:true};
    return {grant:diagnosticGrant,message:diagnosticGrant?"已连接（示例）":"",last:diagnosticGrant?Date.now():0,live:0,audit:diagnosticHistory};
  },
  loop_open_logs: () => "~/.loop/logs/loop.log",
  loop_transfers: () => mockTransfers,
  loop_transfer_clear: (a: any) => { const gone = (t: any) => t.status !== "running" && t.status !== "queued" && (!a.phoneId || t.phoneId === a.phoneId); const n = mockTransfers.filter(gone).length; mockTransfers = mockTransfers.filter((t) => !gone(t)); return n; },
  loop_transfer_retry: ({ id }: { id: string }) => {
    const t = mockTransfers.find((x) => x.id === id);
    if (!t || !["failed", "cancelled"].includes(t.status)) throw Error("该文件已在传输或已完成");
    const row = { ...t, status: "running", attempt: (t.attempt || 0) + 1, error: "", done: 0, endedAt: null };
    mockTransfers = mockTransfers.map((x) => x.id === id ? row : x);
    setTimeout(() => {
      if (!mockTransfers.includes(row)) return;
      Object.assign(row, { status: "done", done: row.size, integrity: "verified", endedAt: Date.now() });
      (window as any).__mockEmit?.("loop://transfer", { ...row });
    }, 800);
    return { ...row };
  },
  loop_transfer_cancel: (a: any) => { mockTransfers = mockTransfers.map((t) => (t.id === a.id || t.batch === a.id) && (t.status === "running" || t.status === "queued") ? { ...t, status: "cancelled", endedAt: Date.now() } : t); mockTransfers.forEach((t) => (window as any).__mockEmit?.("loop://transfer", t)); return null; },
  loop_transfer_send: (a: any) => mockXfer(a.phoneId, "up", a.files.map((f: string) => ({ name: f.split("/").pop(), size: 48_000_000 }))),
  loop_transfer_pull: (a: any) => mockXfer(a.phoneId, "down", a.files.map((f: any) => ({ name: f.path.split("/").pop(), size: f.size || 2_400_000, folder: !!f.dir, files: f.dir ? 37 : 0 }))),
  loop_phone_ls: (a: any) => {
    const t = Math.round(now / 1000);
    const d = (name: string, ago = 86400) => ({ path: `${a.path}/${name}`, name, dir: true, size: 0, modified: t - ago, kind: "folder" });
    const f = (name: string, size: number, kind: string, ago = 3600) => ({ path: `${a.path}/${name}`, name, dir: false, size, modified: t - ago, kind });
    if (a.path === "/sdcard") return [d("Android"), d("DCIM", 3600), d("Download", 7200), d("Movies"), d("Pictures", 600), d(".thumbnails"), f("备忘.txt", 1200, "doc")];
    if (a.path === "/sdcard/DCIM") return [d("Camera", 3600), d("Screenshots", 600)];
    if (a.path.endsWith("Camera")) return Array.from({ length: 14 }, (_, i) => f(`IMG_202611${String(17 - (i % 9)).padStart(2, "0")}_${1000 + i}.jpg`, 2_100_000 + i * 90_000, "image", 3600 * (i + 1)));
    if (a.path.endsWith("Download")) return [d("Loop", 600), f("报价单.pdf", 180_000, "doc", 86400), f("店铺视频.mp4", 48_000_000, "video", 7200)];
    return [];
  },
  loop_remove_account: (a: any) => { const i = accounts.findIndex((x: any) => x.id === a.accountId); if (i >= 0) accounts.splice(i, 1); return null; },
  loop_phone_files: () => [
    {path:"/sdcard/DCIM/Camera/VID_1.mp4",name:"VID_1.mp4",size:81000201,modified:Math.round(now/1000),kind:"video"},
    { path: "/sdcard/DCIM/Camera/IMG_20261117.jpg", name: "IMG_20261117.jpg", size: 2_400_000, modified: Math.round(now / 1000) - 3600, kind: "image" },
    { path: "/sdcard/Download/报价单.pdf", name: "报价单.pdf", size: 180_000, modified: Math.round(now / 1000) - 86400, kind: "doc" } ],
  loop_phone_file_preview: (a:any) => [mockPoster(a.path), a.path.endsWith(".mp4")?63200:0],
  // `/?mock&ticket=<base64 json>`: a real one-time WebRTC ticket for checking the cloud screen.
  // `/?mock&ticket=…` (one ticket) or `&tickets=<url>` (a fresh one per call, local check only).
  loop_cloud_ticket: async () => {
    const q = new URLSearchParams(location.search);
    if (q.get("tickets")) { (window as any).__ticketCalls = ((window as any).__ticketCalls ?? 0) + 1; return (await fetch(q.get("tickets")!)).json(); }
    return JSON.parse(atob(q.get("ticket") ?? "e30="));
  },
  list_devices: () => {
    if (adbSt.phase !== "found") throw "没有找到 adb";
    return mockDevs;
  },
  loop_usb_to_wifi: async () => { await new Promise((r) => setTimeout(r, 600)); return "192.168.1.23:5555"; },
  loop_pair_wireless: async ({ code }: { code: string }) => {
    await new Promise(resolve => setTimeout(resolve, 500));
    if (code === "000000") throw "配对码已失效，请重新打开配对弹窗";
  },
  loop_set_cloud_keys: (a: any) => { if (!a.accessKey || !a.secretKey) throw "AK / SK 都要填"; cloudKeys = true; return null; },
  loop_add_phone: async (a: any) => {
    await new Promise((r) => setTimeout(r, 500));
    const d = mockDevs.find((x) => x.serial === a.serial);
    if (!d && !a.serial.includes(":")) throw `adb 里没有 ${a.serial}`;
    const id = `P${phones.length + 1}`;
    phones.push({ id, name: a.name || d?.model || a.serial, region: a.region, serial: a.serial, city: null, exitIp: null, timezone: "Asia/Shanghai", quietFrom: "00:30", quietTo: "07:00", persona: null, accounts: [], running: null, next: null, needsYou: 0, model: d?.model ?? null } as any);
    (window as any).__mockEmit?.("loop://changed", null);
    return id;
  },
  loop_add_cloud_phone: async (a: any) => {
    if (!cloudKeys) throw "还没填云机的 AK / SK";
    await new Promise((r) => setTimeout(r, 800));
    const id = `P${phones.length + 1}`;
    phones.push({ id, name: a.name || a.phoneCode, region: a.region, serial: "127.0.0.1:40123", cloud: a.phoneCode, city: null, exitIp: null, timezone: "Asia/Shanghai", quietFrom: "00:30", quietTo: "07:00", persona: null, accounts: [], running: null, next: null, needsYou: 0, model: "vmaos 云手机" } as any);
    (window as any).__mockEmit?.("loop://changed", null);
    return id;
  },
  loop_add_account: (a: any) => {
    const ph = phones.find((x) => x.id === a.serial || x.serial === a.serial);
    if (!ph) throw `没有这部手机：${a.serial}`;
    if (accounts.some(x => x.handle === a.handle && x.platform === a.platform && x.phoneId === ph.id)) throw "同平台账号已存在";
    const id = `acc${accounts.length + 1}`;
    const personaId = a.personaId || "p_"+id;
    if (!a.personaId) personas[personaId] = {voice:a.voice, rules:a.rules};
    const personaName = a.personaId ? (accounts.find((x: any) => x.personaId === a.personaId)?.personaName ?? a.persona) : a.persona;
    accounts.push({ id, handle: a.handle, platform: a.platform ?? "xhs", phoneId: ph.id, personaId, personaName, topic: "", status: "new", statusNote: "", followers: null as any, followersAt: null as any, delta: null as any, trend: [], needsYou: 0, replyTrust: "confirm" });
    ph.accounts.push(a.handle);
    (window as any).__mockEmit?.("loop://changed", null);
    return id;
  },
  server_config: () => {
    // `/?mock&ws=<port>:<token>` connects the mock UI to a running debug app's video server.
    const ws = new URLSearchParams(location.search).get("ws")?.split(":");
    return ws ? { port: Number(ws[0]), token: ws[1] } : { port: 1, token: "x" };
  },
};

// ---- the phone's 对话 (/mobile.html?mock): our own question streams back; `__mockRemoteTurn(threadId)` plays the
// computer asking in a thread (chat-start, chat-delta with seq, chat-done) so "watch someone else's answer" can be tried ----
const mockExtraMsgs: Record<string, any[]> = {};
// /?mock&reply-colors — exercise native replies and a saved, light-only widget together.
if (q0.has("reply-colors")) {
  const id = "preview-reply-colors";
  mockThreads.unshift({ id, title: "核对发布安排", sub: "原稿与表单", createdAt: now, lastAt: now, refs: [] });
  mockExtraMsgs[id] = [
    { id: "preview-draft", role: "loop", at: now, action: null, meta: null,
      text: ":::post\n标题：周末的阳台小菜园\n正文：薄荷已经冒出了新叶。今天先剪下几枝，留给明早的柠檬茶。\n:::" },
    { id: "preview-form", role: "loop", at: now, action: null, meta: null,
      text: "| 平台 | 进度 |\n|---|---|\n| 小红书 | 待核对 |",
      widget: `<style>
        :root { color-scheme:light; --text:#222; --text-muted:#aaa; --surface:white; }
        form { display:grid; gap:10px; background:white; color:#222; }
        label { display:grid; gap:4px; }
        input, select { color:#222; background:#fff; }
        small { color:var(--text-muted); }
        footer { display:flex; align-items:center; justify-content:space-between; }
      </style>
      <form data-dynamic-ui-widget>
        <strong>发布安排</strong>
        <label>标题<input placeholder="填写标题"></label>
        <label>发布时段<select><option>上午</option><option>下午</option></select></label>
        <small>当前仅预览，未发布到任何平台。</small>
        <footer><button type="reset">重置</button><button type="button" class="primary" disabled>待确认</button></footer>
      </form>
      <script>
        new ResizeObserver(() => parent.postMessage({
          type: "dynamic-ui-height", height: document.body.offsetHeight + 26
        }, "*")).observe(document.body);
      </script>` },
  ];
}
let mockInflight: { key: string; threadId: string; text: string; timeline: any[]; seq: number } | null = null;
const mockSay = (ev: string, p: any) => (window as any).__mockEmit?.(`loop://${ev}`, p);
let mockMsgId = 100;
function mockTurn(threadId: string, key: string, question: string | null, parts: string[], remote: boolean): Promise<void> {
  return new Promise((resolve) => {
    const list = (mockExtraMsgs[threadId] ??= []);
    if (question) list.push({ id: `m${++mockMsgId}`, role: "user", text: question, action: null, meta: null, at: Date.now() });
    mockInflight = { key, threadId, text: "", timeline: [], seq: 0 };
    if (remote) mockSay("chat-start", { key, threadId });
    parts.forEach((part, i) => setTimeout(() => {
      if (!mockInflight || mockInflight.key !== key) return;
      mockInflight.seq += 1;
      const step = i === 0 ? "查看 @树语 的数据" : undefined;
      if (step) mockInflight.timeline.push({ t: "step", label: step });
      mockInflight.text += part;
      mockSay("chat-delta", { key, delta: part, reset: false, step, threadId, seq: mockInflight.seq });
    }, 350 * (i + 1)));
    setTimeout(() => {
      list.push({ id: `m${++mockMsgId}`, role: "loop", text: parts.join(""), action: null, meta: null, at: Date.now() });
      mockInflight = null;
      mockSay("chat-done", { key, threadId });
      resolve();
    }, 350 * (parts.length + 1));
  });
}
const MOCK_ANSWER = ["好的，", "我看了一下", "@树语 最近的数据：", "\n\n- 粉丝 +1,204", "\n- 互动是平时的 4.2 倍", "\n\n要我接着回评论吗？"];
(window as any).__mockRemoteTurn = (threadId = "t1") => mockTurn(threadId, `remote${Date.now()}`, "（电脑上问的）最近数据怎么样？", MOCK_ANSWER, true);
const cancelledPlans = new Set<string>();
const completedActions = new Set<string>();
const baseMessages = handlers.loop_messages;
handlers.loop_messages = (a: any) => [
  ...(a.threadId.startsWith("preview-") ? [] : baseMessages(a)), ...(mockExtraMsgs[a.threadId] ?? [])
].sort((a,b)=>a.at-b.at).map(m=>cancelledPlans.has(m.id) ? {...m,action:{...m.action,cancelled:true}} : completedActions.has(m.id) ? {...m,action:{...m.action,done:true}} : m);
if (location.pathname.includes("mobile")) {
  handlers.loop_chat_inflight = (a: any) => (mockInflight && mockInflight.threadId === a.threadId ? { ...mockInflight } : null);
  handlers.loop_chat = async (a: any) => {
    (window as any).__lastChat = a;
    const threadId = a.threadId || "tnew";
    if (!a.threadId && !mockThreads.some((t) => t.id === threadId)) mockThreads = [{ id: threadId, title: String(a.text).slice(0, 12), sub: "…", createdAt: Date.now(), lastAt: Date.now(), refs: [] }, ...mockThreads];
    await mockTurn(threadId, a.streamKey ?? `own${Date.now()}`, a.text, MOCK_ANSWER, false);
    return { threadId, messageId: `m${mockMsgId}`, text: MOCK_ANSWER.join(""), action: null };
  };
}

// /?mock&chat-reply：同一轮重复发现事件、流式 Markdown 和切换话题后的历史回放。
if (q0.has("chat-reply")) {
  const id = "preview-chat-reply";
  mockThreads.unshift({ id, title: "浏览任务核对", sub: "对话预览", createdAt: now, lastAt: now, refs: [] });
  const timeline = ["技能", "工具", "技能", "工具"].map(kind => ({ t: "step", label: `正在判断需要哪些${kind}` }));
  const answer = [
    "## 浏览任务核对\n\n已匹配 **小红书** 账号。以下是参数预览，尚未操作手机。",
    "\n\n| 账号 | 平台 | 时长 |\n| --- | --- | ---: |\n| @树语 | 小红书 | 10 分钟 |",
    "\n\n参数 `run_seconds` 的单位是秒。\n\n```json\n{\n  \"run_seconds\": 600\n}\n```",
    `\n\n![示例图](${replyIcon})\n\n![缺失图片](file:///missing.png)`
  ];
  const list = mockExtraMsgs[id] = [] as any[];
  handlers.loop_chat = async (a: any) => {
    (window as any).__lastChat = a;
    const key = a.streamKey;
    list.push({ id: "m" + ++mockMsgId, role: "user", text: a.text, at: Date.now() });
    mockSay("chat-start", {key, threadId: id});
    let seq = 0;
    for (const item of timeline) mockSay("chat-delta", {key, threadId: id, step: item.label, delta: "", seq: ++seq});
    await new Promise(resolve => setTimeout(resolve, 12000));
    for (const part of answer) {
      mockSay("chat-delta", {key, threadId: id, delta: part, seq: ++seq});
      await new Promise(resolve => setTimeout(resolve, 650));
    }
    const messageId = "m" + ++mockMsgId, text = answer.join("");
    list.push({id:messageId, role:"loop", text, thinking:{timeline, ms:12000}, at:Date.now()});
    mockSay("chat-done", {key, threadId: id});
    return {threadId: id, messageId, text, action:null};
  };
}

// Exercise a long-running turn, queued follow-ups and insertion in /?mock&queue.
if (q0.has("queue")) {
  const pending = new Map<string, { threadId: string; finish: (action: string) => void }>();
  const busy = new Set<string>();
  const next = (threadId: string) => {
    busy.delete(threadId);
    for (const entry of pending.values()) {
      if (entry.threadId === threadId) { entry.finish("send"); break; }
    }
  };
  handlers.loop_chat_queue_action = ({threadId, key, action}) => {
    const entry = pending.get(key);
    if (!entry || entry.threadId !== threadId) throw Error("消息已离开队列");
    entry.finish(action);
  };
  handlers.loop_chat = async ({threadId, text, streamKey: key}) => {
    if (!threadId) {
      threadId = "preview-" + Date.now();
      mockThreads.unshift({ id: threadId, title: text, sub: "", createdAt: Date.now(), lastAt: Date.now(), refs: [] });
    }
    const list = mockExtraMsgs[threadId] ??= [];
    if (busy.has(threadId)) {
      const action = await new Promise<string>(finish => {
        pending.set(key, { threadId, finish });
        mockSay("chat-queued", { key, threadId });
      });
      pending.delete(key);
      if (action === "remove") return {threadId, replyStatus: "removed"};
      if (action === "insert") {
        const messageId = "m" + ++mockMsgId;
        list.push({id: messageId, role: "user", text, at: Date.now()});
        return {threadId, messageId, replyStatus: "inserted"};
      }
    }
    busy.add(threadId);
    list.push({id: "m" + ++mockMsgId, role: "user", text, at: Date.now()});
    mockSay("chat-start", { key, threadId });
    await new Promise(resolve => setTimeout(resolve, 5000));
    const messageId = "m" + ++mockMsgId;
    const answer = "演示回复已完成";
    list.push({id: messageId, role: "loop", text: answer, at: Date.now()});
    mockSay("chat-done", {key, threadId});
    next(threadId);
    return {threadId, messageId, text: answer, action: null};
  };
}

export function installMock() {
  let n = 0;
  const cbs = new Map<number, (e: any) => void>();
  const listeners = new Map<string, number[]>();
  (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(event: string, id: number) {
      listeners.set(event, (listeners.get(event) ?? []).filter(key => key !== id));
      cbs.delete(id);
    },
  };
  (window as any).__mockEmit = (event: string, payload: any) => (listeners.get(event) ?? []).forEach((id) => cbs.get(id)?.({ event, id: 0, payload }));
  (window as any).__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    transformCallback: (f: (e: any) => void) => { const id = ++n; cbs.set(id, f); return id; },
    invoke: async (cmd: string, args: any) => {
      if (cmd === "plugin:event|listen") { listeners.set(args.event, [...(listeners.get(args.event) ?? []), args.handler]); return args.handler; }
      if (cmd.startsWith("plugin:event")) return n;
      if (cmd === "plugin:dialog|save" && args?.options?.defaultPath?.startsWith("Loop-诊断")) return "/mock/Loop-诊断.txt";
      if (cmd === "plugin:dialog|open" && args?.options?.filters?.some((f: any) => f.extensions.length===1 && f.extensions.includes("json"))) return "/mock/models.json";
      if (cmd==="plugin:dialog|open" && args?.options?.filters?.some((f:any)=>f.extensions?.includes("mov"))) return ["/mock/封面.png","/mock/配图.jpg"];
      // The file picker returns two sample files.
      if (cmd === "plugin:dialog|open") return args?.options?.multiple ? ["/Users/me/Desktop/封面.png", "/Users/me/Documents/上周数据.csv"] : "/Users/me/Desktop/封面.png";
      const h = handlers[cmd];
      if (!h) { console.log("mock: no-op", cmd, args); return null; }
      return h(args ?? {});
    },
  };
}
