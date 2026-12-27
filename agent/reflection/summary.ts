import { livePrompt } from "../../shared/live-prompts";
import { SUMMARY_SYSTEM } from "../prompts/reflection";
export { SUMMARY_SYSTEM };
/**
 * What a 对话 topic was about: a rolling summary (the previous one + the new messages), and
 * concrete decisions in the new messages, identified by their original position.
 */
import { Output } from "ai";
import { streamJson } from "../models/model-stream";
import { z } from "zod";
import { withDefaults } from "../models/lenient";
import { Decision } from "./preference";
import { type Cap, type Router, cost } from "../models/router";

export interface SummaryRequest {
  title: string;
  /** Today's date (YYYY-MM-DD), to turn「明天」into a date. */
  today: string;
  previous?: string | null;
  messages: { role: "user" | "loop"; text: string }[];
}

export function buildSummaryPrompt(r: SummaryRequest): string {
  const msgs = r.messages.map((m, i) => `[${i+1}] ${m.role === "user" ? "用户" : "Loop"}：${m.text.slice(0, 1500)}`);
  return [`今天：${r.today}`, `话题：${r.title}`, "", "上一版摘要：", r.previous?.trim() || "（没有）", "", "新消息：", ...msgs].join("\n");
}

const Note = Decision.extend({ message: z.number().int().positive() });

export function parseSummary(text: string): { summary: string; decisions: z.infer<typeof Note>[] } {
  const s = text.indexOf("{");
  const e = text.lastIndexOf("}");
  if (s < 0 || e <= s) throw new Error(`model did not return JSON: ${text.slice(0, 120)}`);
  const raw = withDefaults({ summary: "", decisions: [] }, JSON.parse(text.slice(s, e + 1)));
  const notes = (Array.isArray(raw.decisions) ? raw.decisions : []).flatMap((n: unknown) => {
    const p = Note.safeParse(n);
    return p.success ? [p.data] : [];
  });
  return { summary: String(raw.summary ?? "").trim(), decisions: notes.slice(0, 8) };
}

export async function summarize(router: Router, req: SummaryRequest) {
  const cap: Cap = (["summary", "chat", "reply"] as Cap[]).find((c) => router.configured(c)) ?? "summary";
  if (!router.configured(cap)) throw new Error("写摘要用的模型还没配置（设置 → 用哪个模型）");
  const { model, route } = router.model(cap);
  const res = await streamJson({
    model,
    system: livePrompt("SUMMARY_SYSTEM", SUMMARY_SYSTEM),
    prompt: buildSummaryPrompt(req),
    ...(route.json === "none" ? {} : { output: Output.json() }),
    temperature: 0.2,
    maxOutputTokens: 1200,
  });
  const usage = { inputTokens: res.usage?.inputTokens, outputTokens: res.usage?.outputTokens, cachedTokens: res.usage?.inputTokenDetails?.cacheReadTokens };
  return { ...parseSummary(res.text), costCny: cost(route.price, usage), model: route.model, usage, cap };
}
