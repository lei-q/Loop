import { livePrompt } from "../../shared/live-prompts";
import { TRIAGE_SYSTEM as SYSTEM } from "../prompts/phone";
export { SYSTEM };
/**
 * `triage`: a skill step is stuck (what it expects is not on screen). Look at the screen and
 * say why, and what single action would get past it: close a popup, go back, wait, or nothing.
 * Same model as `locate` unless `triage` has its own route. Never decides to submit anything.
 */
import { Output } from "ai";
import { streamJson } from "../models/model-stream";
import { z } from "zod";
import { treeIndices } from "./locate";
import { type Router, cost } from "../models/router";
import { withDefaults } from "../models/lenient";

export interface TriageRequest {
  /** What the stuck step is trying to do (its intent). */
  goal: string;
  /** What the step waits for, e.g. `text "粉丝"`. */
  expect: string;
  /** Package of the app the skill works in. */
  app: string;
  /** Package of the focused window, when known. */
  foreground?: string | null;
  tree: string;
  screenshotB64?: string;
  screenshotMime?: string;
  screenW: number;
  screenH: number;
  accountId?: string | null;
  runId: string;
}

export type TriageState = "popup" | "wrong_page" | "on_target" | "loading" | "human_only" | "unknown";
export type TriageAction = "tap" | "back" | "wait" | "none";

export interface TriageResult {
  state: TriageState;
  action: TriageAction;
  node: number | null;
  x: number | null;
  y: number | null;
  confidence: number;
  reason: string;
  costCny: number;
  model?: string;
  usage?: { inputTokens?: number; outputTokens?: number; cachedTokens?: number };
}

const Answer = z.object({
  state: z.enum(["popup", "wrong_page", "on_target", "loading", "human_only", "unknown"]),
  action: z.enum(["tap", "back", "wait", "none"]),
  node: z.number().int().nullable(),
  x: z.number().int().nullable(),
  y: z.number().int().nullable(),
  confidence: z.number().min(0).max(1),
  reason: z.string(),
});
type Answer = z.infer<typeof Answer>;

export function buildPrompt(req: TriageRequest): string {
  return `这一步要做：${req.goal || "（没写）"}
它在等：${req.expect || "（没写）"}
App：${req.app}
前台窗口：${req.foreground || "（不知道）"}
屏幕尺寸：${req.screenW}×${req.screenH}
界面结构：
${req.tree.trim() || "（空，只能看截图）"}`;
}

/** Keep the answer to what the runtime can act on. */
export function sanitize(a: Answer, req: TriageRequest, treeIdx: Set<number>): Omit<TriageResult, "costCny"> {
  let node = a.node != null && treeIdx.has(a.node) ? a.node : null;
  let x = a.x;
  let y = a.y;
  if (node != null || x == null || y == null || x < 0 || y < 0 || x >= req.screenW || y >= req.screenH) {
    x = null;
    y = null;
  }
  let action = a.action;
  // A tap needs somewhere to tap; human-only screens are never touched.
  if (action === "tap" && node == null && x == null) action = "none";
  if (a.state === "human_only" || a.state === "on_target" || a.state === "unknown") action = "none";
  if (action !== "tap") {
    node = null;
    x = null;
    y = null;
  }
  return { state: a.state, action, node, x, y, confidence: action === "none" ? 0 : a.confidence, reason: a.reason };
}

export function parseAnswer(text: string): Answer {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error(`model did not return JSON: ${text.slice(0, 120)}`);
  return Answer.parse(withDefaults({ reason: "" }, JSON.parse(text.slice(start, end + 1))));
}

export async function triage(router: Router, req: TriageRequest): Promise<TriageResult> {
  const none = (reason: string): TriageResult => ({ state: "unknown", action: "none", node: null, x: null, y: null, confidence: 0, reason, costCny: 0 });
  if (router.route("triage").provider === "stub") return none("stub 不判断");
  if (!router.configured("triage")) return none("看屏幕的模型还没配置 API Key");
  const { model, route } = router.model("triage");
  const content: Array<{ type: "text"; text: string } | { type: "image"; image: string; mediaType: string }> = [{ type: "text", text: buildPrompt(req) }];
  if (req.screenshotB64) content.push({ type: "image", image: req.screenshotB64, mediaType: req.screenshotMime ?? "image/png" });
  const jsonMode = route.json;
  const res = await streamJson({
    model,
    system: livePrompt("TRIAGE_SYSTEM", SYSTEM),
    messages: [{ role: "user", content }],
    ...(jsonMode === "none" ? {} : { output: Output.object({ schema: Answer }) }),
    temperature: 0,
  });
  const usage = { inputTokens: res.usage?.inputTokens, outputTokens: res.usage?.outputTokens, cachedTokens: res.usage?.inputTokenDetails?.cacheReadTokens };
  const answer = parseAnswer(res.text);
  return { ...sanitize(answer, req, treeIndices(req.tree)), costCny: cost(route.price, usage), model: route.model, usage };
}
