import { livePrompt } from "../../shared/live-prompts";
import { EXPLORE_SYSTEM } from "../prompts/phone";
export { EXPLORE_SYSTEM };
/**
 * `explore_step`: one step of skill exploration. The Rust side observes the phone, sends the
 * goal + history + current screen, executes the returned action through the gateway, and
 * calls again. When the goal is reached the model returns `done` with a draft skill YAML
 * written from what actually worked. The draft is reviewed by a developer before use.
 */
import { Output } from "ai";
import { streamJson } from "../models/model-stream";
import { z } from "zod";
import { type Router, cost, requirePhoneModel } from "../models/router";
import { withDefaults } from "../models/lenient";

export interface ExploreStepRequest {
  goal: string;
  app: string;
  /** Steps taken so far, oldest first: what was done and what happened. */
  history: { action: unknown; selector?: unknown; result: string; screenSummary?: string }[];
  tree: string;
  screenshotB64?: string;
  screenshotMime?: string;
  screenW: number;
  screenH: number;
  stepsLeft: number;
}

const Action = z.object({
  kind: z.enum(["tap", "long_press", "swipe", "input", "back", "launch", "wait", "done", "give_up"]),
  node: z.number().int().nullable().describe("tree index to tap / type into"),
  dir: z.enum(["up", "down", "left", "right"]).nullable().describe("for swipe: finger direction"),
  text: z.string().nullable().describe("for input"),
  reason: z.string().describe("one short Chinese sentence"),
  observation: z.string().describe("what the current screen is, in a few Chinese words"),
  skillYaml: z.string().nullable().describe("only with done: the draft skill YAML"),
});
export type ExploreAction = z.infer<typeof Action>;

/** Words that often label the entry to device / account information pages. */
const ENTRY_HINTS = ["关于", "我的设备", "设备信息", "本机", "版本", "系统", "个人", "我", "资料", "主页", "更多", "全部"];

/** Tree lines whose label shares characters with the goal or a common entry word. */
export function candidates(goal: string, tree: string, limit = 6): string[] {
  const goalChars = new Set([...goal.replace(/[的了吗呢这台读取查看手机一个]/g, "")]);
  const scored: { line: string; score: number }[] = [];
  for (const line of tree.split(/\r?\n/)) {
    const label = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1]).join(" ");
    if (!label.trim()) continue;
    let score = [...new Set([...label])].filter((c) => goalChars.has(c)).length;
    if (ENTRY_HINTS.some((h) => label.includes(h))) score += 2;
    if (score > 0) scored.push({ line, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((s) => s.line);
}

export function buildExplorePrompt(r: ExploreStepRequest): string {
  const hist = r.history.length
    ? r.history
        .slice(-12)
        .map((h, i) => `${i + 1}. ${JSON.stringify(h.action)}${h.selector ? ` 选择器=${JSON.stringify(h.selector)}` : ""} → ${h.result}${h.screenSummary ? `（${h.screenSummary}）` : ""}`)
        .join("\n")
    : "（还没有）";
  return `目标：${r.goal}
App：${r.app}
剩余步数：${r.stepsLeft}
已做的步骤：
${hist}
当前屏幕（${r.screenW}×${r.screenH}）：
${r.tree.trim() || "（空，可能需要截图）"}
${(() => {
  const c = candidates(r.goal, r.tree);
  return c.length ? `\n当前屏幕上可能相关的元素（先考虑这些，再考虑滑动）：\n${c.join("\n")}` : "";
})()}`;
}

export function parseAction(text: string): ExploreAction {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error(`model did not return JSON: ${text.slice(0, 120)}`);
  const raw = JSON.parse(text.slice(start, end + 1));
  const filled = withDefaults({ node: null, dir: null, text: null, reason: "", observation: "", skillYaml: null }, raw);
  return Action.parse(filled);
}

export async function exploreStep(router: Router, req: ExploreStepRequest) {
  requirePhoneModel(router);
  const { text, ...answer } = await phoneJson(router, req, livePrompt("EXPLORE_SYSTEM", EXPLORE_SYSTEM), buildExplorePrompt(req));
  return { ...answer, action: parseAction(text) };
}

export async function phoneJson(router: Router, req: Pick<ExploreStepRequest, "screenshotB64" | "screenshotMime">, system: string, prompt: string, maxOutputTokens = 2500) {
  const { model, route } = router.model("phone");
  const content: Array<{ type: "text"; text: string } | { type: "image"; image: string; mediaType: string }> = [
    { type: "text", text: prompt },
  ];
  if (route.screenshots !== false && req.screenshotB64) content.push({ type: "image", image: req.screenshotB64, mediaType: req.screenshotMime ?? "image/png" });
  const jsonMode = route.json;
  // Parse the text ourselves instead of failing hard on schema drift: models often omit
  // nullable fields. Missing fields are filled before validation.
  const res = await streamJson({
    model,
    system,
    messages: [{ role: "user", content }],
    // json(): JSON mode without a strict schema; we validate (and fill defaults) ourselves.
    ...(jsonMode === "none" ? {} : { output: Output.json() }),
    temperature: 0,
    maxOutputTokens,
  });
  const usage = {
    inputTokens: res.usage.inputTokens,
    outputTokens: res.usage.outputTokens,
    cachedTokens: res.usage.inputTokenDetails?.cacheReadTokens,
  };
  return { text: res.text, costCny: cost(route.price, usage), model: route.model, usage };
}
