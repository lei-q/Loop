import { livePrompt } from "../../shared/live-prompts";
import { businessTranscript } from "../prompts/operations";
import { withLens } from "../../shared/lens";
/**
 * loop-agent: JSON-RPC 2.0 over stdio, one JSON object per line.
 * Methods: ping, routes, locate, triage, explore_step, reply, caption, chat. stdout carries protocol only; logs go to stderr.
 */
import { analyzeAccount, type ReviewRequest } from "../operations/review";
import { interpretDecision } from "../skills/decision";
import { aliases, type AliasesRequest } from "../reflection/aliases";
import { businessDraft, type BusinessDraft } from "../operations/business";
import { caption, type CaptionRequest, rewriteForPlatform, type RewriteRequest } from "../publishing/caption";
import { chat, type ChatRequest } from "../planner/chat";
import { dream, type DreamRequest } from "../reflection/dream";
import { summarize, type SummaryRequest } from "../reflection/summary";
import { takeHostReply, notifyHost } from "./host";
import { errandSkill, type ErrandSkillRequest, errandStep, type ErrandStepRequest, errandVerify, type ErrandVerifyRequest, errandProgress, type ErrandProgressRequest, errandLessons, type ErrandLessonsRequest, errandPlaybook, type ErrandPlaybookRequest } from "../phone/errand";
import { skillStep } from "../phone/skill";
import { exploreStep, type ExploreStepRequest } from "../phone/explore";
import { locate, type LocateRequest } from "../phone/locate";
import { reply, type ReplyRequest } from "../operations/reply";
import { triage, type TriageRequest } from "../phone/triage";
import { probeCodex } from "../computer/codex/app-server";
import { runComputerTask, stopComputerTask, steerComputerTask } from "../computer/codex/task";

// stdout carries the protocol; SDK warnings (e.g. json_object fallback) would only add noise.
(globalThis as any).AI_SDK_LOG_WARNINGS = false;
import { Router, cost } from "../models/router";
import { streamJson } from "../models/model-stream";
import { explainError } from "../models/retry";
import { thinkingCaps } from "../models/thinking";
import { mcp, type ServerCfg } from "../mcp/mcp";
import { levelOf } from "../mcp/policy";

type Handler = (params: any) => Promise<unknown>;

export function handlers(router: Router): Record<string, Handler> {
  const activeChats = new Map<string, AbortController>();
  return {
    ping: async () => ({ ok: true, version: "0.1.0" }),
    routes: async () =>
      Object.fromEntries(
        (["locate", "triage", "extract", "reply", "caption", "classify_sensitive", "summary", "chat", "phone", "explore"] as const).map((c) => [
          c,
          router.describe(c),
        ]),
      ),
    locate: (p: LocateRequest) => locate(router, p),
    // Text-only business inference. No Loop tools or conversation history are exposed.
    sma_text: async (p: { prompt: string; capability?: string; meetingTokens?: number }) => {
      const { model, route } = router.model(p.capability === "sma_text" ? "sma_text" : "chat");
      const res = await streamJson({ model, prompt: p.prompt, maxOutputTokens: Math.min(32000, p.meetingTokens || 4096) });
      const usage = { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens,
        cachedTokens: res.usage.inputTokenDetails?.cacheReadTokens };
      return { text: res.text, model: route.model, usage, costCny: cost(route.price, usage) };
    },
    triage: (p: TriageRequest) => triage(router, p),
    skill_step: (p) => skillStep(router, p),
    explore_step: (p: ExploreStepRequest) => exploreStep(router, p),
    errand_step: (p: ErrandStepRequest) => errandStep(router, p),
    errand_skill: (p: ErrandSkillRequest) => errandSkill(router, p),
    errand_verify: (p: ErrandVerifyRequest) => errandVerify(router, p),
    errand_progress: (p: ErrandProgressRequest) => errandProgress(router, p),
    errand_lessons: (p: ErrandLessonsRequest) => errandLessons(router, p),
    errand_playbook: (p: ErrandPlaybookRequest) => errandPlaybook(router, p),
    reply: (p: ReplyRequest) => reply(router, p),
    business_draft: (p: BusinessDraft) => businessDraft(router, p),
    broadcast_rewrite: (p: RewriteRequest) => rewriteForPlatform(router,p),
    caption: (p: CaptionRequest) => caption(router, p),
    phone_decision: (p) => interpretDecision(router, p),
    chat: async (p: ChatRequest) => {
      if ("agent" in p && p.agent != null) throw Error("旧版角色任务不能作为主对话执行。");
      if (!p.streamKey) return chat(router, p);
      const controller = new AbortController();
      activeChats.set(p.streamKey, controller);
      try {
        return await chat(router, p, undefined, undefined, controller.signal);
      } finally {
        activeChats.delete(p.streamKey);
      }
    },
    chat_stop: async ({ key }: { key: string }) => {
      activeChats.get(key)?.abort();
      return { ok: true };
    },
    // A single document, no account context, conversation history or executable tools.
    reference_extract: async ({ mediaType, data }: { mediaType: string; data: string }) => {
      const { model, route } = router.model("chat");
      const res = await streamJson({
        model,
        system: livePrompt("businessTranscript", businessTranscript),
        messages: [{ role: "user", content: [
          { type: "text", text: "提取这份资料供本人核对。" },
          mediaType === "application/pdf" ? { type:"file", data, mediaType } : { type:"image", image:data, mediaType },
        ] }],
        maxOutputTokens: 8192,
      });
      const usage = { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, cachedTokens: res.usage.inputTokenDetails?.cacheReadTokens };
      return { text: res.text, usage, model: route.model, costCny: cost(route.price, usage) };
    },
    dream: (p: DreamRequest) => dream(router, p),
    aliases: (p: AliasesRequest) => aliases(router, p),
    summary: (p: SummaryRequest) => summarize(router, p),
    account_research: (p: ReviewRequest) => analyzeAccount(router, p),
    // 设置 → MCP: connect once and list what the server offers, each tool with its level.
    mcp_test: async (p: { name: string; cfg: ServerCfg }) => {
      const r = await mcp.test(p.name, p.cfg);
      if (!r.ok) return r;
      return {
        ok: true,
        tools: r.tools.map((t) => ({ name: t.name, title: t.title ?? "", description: t.description ?? "", level: levelOf(t.annotations, p.cfg.tools?.[t.name]), serverLevel: levelOf(t.annotations) })),
      };
    },
    // 设置 → MCP → 重新连接 / the server was removed or changed: drop the connection and what was learned about it.
    mcp_restart: async (p: { name: string }) => {
      await mcp.restart(p.name);
      return { ok: true };
    },
    // 思考 switch: what the 对话's model can do (the reply model when no chat model is set).
    thinking_caps: async () => {
      const cap = router.configured("chat") ? "chat" : router.configured("reply") ? "reply" : null;
      if (!cap) return { support: "no", alwaysOn: false, levels: false, model: "", protocol: "", reason: "对话用的模型还没配置（设置 → 用哪个模型 → 对话）" };
      return thinkingCaps(router.route(cap));
    },
    codex_probe: async (p: { executable: string; env?: Record<string, string> }) => probeCodex(p.executable, p.env ?? {}),
    computer_task_start: async (p: any) => { void runComputerTask(p, (e) => notifyHost("computer_task_event", e)); return { accepted: true }; },
    computer_task_stop: async (p: { taskId: string }) => ({ stopped: stopComputerTask(p.taskId) }),
    computer_task_steer: async (p: { taskId: string; text: string }) => ({ steered: steerComputerTask(p.taskId, p.text) }),
  };
}

export async function handleLine(line: string, h: Record<string, Handler>): Promise<string | null> {
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
  }
  // Loop answering one of our own calls (host.ts).
  if (takeHostReply(msg)) return null;
  const { id, method, params } = msg ?? {};
  if (id === undefined) return null; // notification
  const fn = h[method];
  if (!fn) return JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } });
  try {
    const context = method === "chat" ? params ?? {} : { task: params?.goal, errand: params?.errandId };
    const result = await withLens(method, context, () => fn(params ?? {}));
    return JSON.stringify({ jsonrpc: "2.0", id, result });
  } catch (e) {
    let message = e instanceof Error ? e.message : String(e);
    // Loop 官方 (the gateway) refuses when the account's credits are used up.
    if (/Budget has been exceeded|budget_exceeded|ExceededBudget/i.test(message)) message = "Loop 官方积分不足：在「账单与用量」里充值后再试";
    console.error(`[loop-agent] ${method} failed: ${message}`);
    message = explainError(message);
    return JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } });
  }
}

if (import.meta.main) {
  const h = handlers(new Router());
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    // Only the new part can hold the newline: a request with attachments can be tens of MB, and
    // rescanning the whole buffer on every chunk would be quadratic.
    let from = buf.length;
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n", from)) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      from = 0;
      if (!line) continue;
      // Requests run concurrently; responses carry their id.
      handleLine(line, h).then((out) => out && process.stdout.write(out + "\n"));
    }
  }
}
