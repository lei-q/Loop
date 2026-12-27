import { livePrompt } from "../../shared/live-prompts";
import { decisionReply } from "../prompts/decision";
import { streamJson } from "../models/model-stream";
import { cost, type Router } from "../models/router";

export interface DecisionInput {
  question: string;
  progress: string;
  reply: string;
}

export function readDecision(raw: string, reply: string) {
  const hold = { action: "discuss", explanation: "" };
  try {
    const value = JSON.parse(raw);
    if (value.action === "discuss" && typeof value.explanation === "string")
      return { ...hold, explanation: value.explanation.slice(0, 320) };
    if (["decline", "end"].includes(value.action) && value.evidence === reply.trim() &&
        reply.length <= 200 && !/[？?「」“”"\n]/.test(reply)) return { ...hold, action: value.action };
  } catch { /* An invalid model answer never resolves a request. */ }
  return hold;
}

/** Read-only turn. Only a user shortcut or a scoped button can authorize continuing. */
export async function interpretDecision(router: Router, input: DecisionInput) {
  const { model, route } = router.model(router.configured("chat") ? "chat" : "reply");
  const res = await streamJson({
    model, system: livePrompt("decisionReply", decisionReply),
    prompt: JSON.stringify(input), maxOutputTokens: 512,
  });
  const usage = { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens,
    cachedTokens: res.usage.inputTokenDetails?.cacheReadTokens };
  return { ...readDecision(res.text, input.reply), usage, model: route.model, costCny: cost(route.price, usage) };
}
