import { livePrompt } from "../../shared/live-prompts";
import { businessReply, chatAdvice } from "../prompts/operations";
import { createHash } from "node:crypto";
import { streamJson } from "../models/model-stream";
import { type Router, cost } from "../models/router";

export interface BusinessDraft {
  screen: { phoneId?: string; package?: string; title?: string; lines: { text: string; side: "me" | "other" | "unknown" }[] };
  account?: { persona: unknown; rules: string[]; references: string[]; memories: string[] } | null;
  accountId?: string;
  sessionId?: string;
  style?: string | null;
  stage?: string;
  goal?: string;
  previous?: string;
  managed?: boolean;
  kind?: "ideas" | "profile";
}

type Result = Awaited<ReturnType<typeof generate>>;
type Session = {
  history: string[];
  draft?: { key: string; at: number; value: Result };
  pending?: { key: string; task: Promise<Result> };
};
const sessions = new WeakMap<Router, Map<string, Session>>();
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Only real screen messages enter history. An unsent draft is never an assistant turn.
// The desktop supplies the reconstructed window on restart, including cropped rows.
export async function businessDraft(router: Router, input: BusinessDraft) {
  const { screen, accountId, account, previous, managed, style, stage, goal } = input;
  const cap = router.configured("chat") ? "chat" : "reply";
  if (!router.configured(cap)) throw new Error("请在设置中配置对话或回复模型");
  const { model, route } = router.model(cap);
  const id = hash([input.sessionId, screen.phoneId, screen.package, screen.title, accountId, route.provider, route.model]);
  const scoped = !!(screen.phoneId && screen.package && screen.title);
  let pool = sessions.get(router);
  if (!pool) sessions.set(router, pool = new Map());
  const session: Session = pool.get(id) ?? { history: [] };
  if (scoped) {
    pool.delete(id);
    pool.set(id, session);
    if (pool.size > 64) pool.delete(pool.keys().next().value!);
  }
  const rows = screen.lines.slice(-32).map(({ text, side }) => JSON.stringify({
    speaker: side === "me" ? "我" : side === "other" ? "对方" : "来源不明",
    text: text.slice(0, 2000),
  }));
  // A newly opened keyboard sometimes leaves only the latest bubbles visible.
  // Extend this session only across an exact overlap of speaker and text.
  let overlap = Math.min(session.history.length, rows.length);
  while (overlap && !rows.slice(0, overlap).every((row,i) =>
    row === session.history[session.history.length - overlap + i])) overlap--;
  session.history = overlap && !input.kind ? session.history.concat(rows.slice(overlap)).slice(-32) : rows;
  const key = hash([input.kind, session.history, !!managed, previous, account, stage, goal, style]);
  const reuse = scoped && !previous && !managed;
  if (reuse && session.draft?.key === key && Date.now() - session.draft.at < 300000) {
    return { ...session.draft.value, cacheHit: true, usage: {}, costCny: 0 };
  }
  if (scoped && !managed && session.pending?.key === key) {
    const result = await session.pending.task;
    return { ...result, cacheHit: true, usage: {}, costCny: 0 };
  }
  session.draft = undefined;
  const task = generate({model, route}, cap, id, session.history, input);
  session.pending = { key, task };
  try {
    const value = await task;
    if (reuse && session.pending?.task === task) session.draft = { key, value, at: Date.now() };
    return value;
  } finally {
    if (session.pending?.task === task) session.pending = undefined;
  }
}

async function generate(
  { model, route }: ReturnType<Router["model"]>, cap: "chat" | "reply", id: string, history: string[],
  { previous, managed, account, stage, goal, style, kind }: BusinessDraft,
) {
  const advice = !managed && (kind === "ideas" || kind === "profile");
  // Keep the prefix stable as messages arrive. Volatile instructions go at the very end.
  const res = await streamJson({
    model,
    system: advice ? chatAdvice(kind === "ideas") : livePrompt(managed ? "business.managed" : "business.reply", businessReply(managed)),
    messages: [
      {
        role: "user", content: ["独立会话 " + id.slice(0, 24), "对话按时间排列", ...history.map((line,i)=>advice ? (i+1)+" "+line : line)].join("\n"),
        ...(route.protocol === "anthropic" ? { providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } } : {}),
      },
      { role: "user", content: JSON.stringify({ account, 当前阶段: stage, 阶段目的: goal || undefined,
        表达习惯: style || undefined, 旧稿: previous || undefined,
        任务: advice ? (kind === "ideas" ? "比较三种回复并分析对话" : "根据原文整理档案") : previous ? "换一个思路，措辞与旧稿有实质区别" : "拟一句自然的回复" }) },
    ],
    ...(route.provider === "openai" ? { providerOptions: { openai: { prompt_cache_key: id } } } : {}),
    maxOutputTokens: advice ? 2400 : managed ? 512 : 1024,
  });
  const usage = { inputTokens: res.usage?.inputTokens, outputTokens: res.usage?.outputTokens, cachedTokens: res.usage?.inputTokenDetails?.cacheReadTokens };
  const meta = { model: route.model, costCny: cost(route.price, usage), usage, cap };
  if (advice) {
    const data = JSON.parse(res.text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi,""));
    const profile = (Array.isArray(data?.profile) ? data.profile : []).flatMap((item:Record<string,unknown>)=>{
      if (!item || typeof item.kind!=="string" || !["进展","信息","倾向","预测","建议"].includes(item.kind) ||
          typeof item.text!=="string" || !item.text.trim() || !Array.isArray(item.evidence)) return [];
      const evidence = item.evidence.filter((n:number)=>Number.isInteger(n) && n>=1 && n<=history.length);
      if (!evidence.length || (["信息","倾向","预测"].includes(item.kind) &&
          !evidence.some((n:number)=>JSON.parse(history[n-1]).speaker==="对方"))) return [];
      return [{kind:item.kind,text:item.text.trim().slice(0,250),evidence}];
    }).slice(0,10);
    if (kind==="profile") {
      if (!profile.length) throw Error("缺少可核对的分析依据");
      return {...meta,text:"",profile};
    }
    const seen = new Set(previous?.split("\n").map(x=>x.trim()));
    const ideas = (Array.isArray(data?.ideas) ? data.ideas : []).flatMap((idea:Record<string,unknown>)=>{
      if (typeof idea?.text!=="string" || typeof idea.label!=="string" || typeof idea.why!=="string") return [];
      const text=idea.text.replace(/[\r\n]+/g," ").trim();
      if (!text || !idea.label.trim() || !idea.why.trim() || seen.has(text)) return [];
      seen.add(text);
      return [{label:idea.label.trim().slice(0,24),text,why:idea.why.trim().slice(0,120)}];
    }).slice(0,3);
    if (ideas.length<3) throw Error("未得到三条不同的新草稿");
    return {...meta,text:ideas[0].text,ideas,profile};
  }
  const text = res.text.trim().replace(/[\r\n]+/g, " ").replace(/^["“]|["”]$/g, "").trim();
  if (!text || text === previous?.trim()) throw new Error("未得到新的草稿");
  return { text, ...meta };
}
