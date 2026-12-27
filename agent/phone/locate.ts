import { livePrompt } from "../../shared/live-prompts";
import { LOCATE_SYSTEM as SYSTEM } from "../prompts/phone";
export { SYSTEM };
/**
 * `locate`: find the element a skill step means (its `intent`) on the current screen.
 * Input is the compact UI tree text and optionally a screenshot. The model answers with a
 * node index from the tree (preferred) or pixel coordinates.
 */
import { Output } from "ai";
import { streamJson } from "../models/model-stream";
import { z } from "zod";
import { type Router, cost } from "../models/router";
import { withDefaults } from "../models/lenient";

export interface LocateRequest {
  intent: string;
  tree: string;
  screenshotB64?: string;
  /** e.g. image/jpeg; defaults to image/png. */
  screenshotMime?: string;
  /** Size of the image the model sees (coordinates are answered in this space). */
  screenW: number;
  screenH: number;
  accountId?: string | null;
  runId: string;
}

export interface LocateResult {
  node: number | null;
  x: number | null;
  y: number | null;
  found: boolean;
  confidence: number;
  reason: string;
  costCny: number;
  model?: string;
  usage?: { inputTokens?: number; outputTokens?: number; cachedTokens?: number };
}

const Answer = z.object({
  found: z.boolean().describe("true only if the element is clearly on screen"),
  node: z.number().int().nullable().describe("index in [brackets] from the UI tree, or null"),
  x: z.number().int().nullable().describe("pixel x of the element centre if no tree node fits, else null"),
  y: z.number().int().nullable(),
  confidence: z.number().min(0).max(1),
  reason: z.string().describe("one short sentence, in Chinese"),
});

/** Fixed instructions first (cache-friendly), the variable screen last. */

export function buildPrompt(req: LocateRequest): string {
  return `要找的元素：${req.intent}
屏幕尺寸：${req.screenW}×${req.screenH}
界面结构：
${req.tree.trim() || "（空）"}`;
}

/** Keep the answer consistent with what the runtime can act on. */
export function sanitize(a: z.infer<typeof Answer>, req: LocateRequest, treeIdx: Set<number>): Omit<LocateResult, "costCny"> {
  let node = a.node != null && treeIdx.has(a.node) ? a.node : null;
  let x = a.x;
  let y = a.y;
  if (x != null && y != null && (x < 0 || y < 0 || x >= req.screenW || y >= req.screenH)) {
    x = null;
    y = null;
  }
  if (node != null) {
    x = null;
    y = null;
  }
  const found = a.found && (node != null || (x != null && y != null));
  return { node, x, y, found, confidence: found ? a.confidence : 0, reason: a.reason };
}

/** Parse a JSON answer from free text (tolerates ```json fences and surrounding words). */
export function parseAnswer(text: string): z.infer<typeof Answer> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error(`model did not return JSON: ${text.slice(0, 120)}`);
  return Answer.parse(withDefaults({ reason: "" }, JSON.parse(text.slice(start, end + 1))));
}

export function treeIndices(tree: string): Set<number> {
  const out = new Set<number>();
  for (const line of tree.split("\n")) {
    const m = /^\[(\d+)\]/.exec(line);
    if (m) out.add(Number(m[1]));
  }
  return out;
}

/**
 * Offline stand-in for development and wiring tests (LOOP_MODEL_LOCATE="stub:text").
 * Picks the clickable tree line whose text or desc shares the most characters with the
 * quoted words in the intent. Never used unless explicitly configured.
 */
export function stubLocate(req: LocateRequest): LocateResult {
  const quoted = [...req.intent.matchAll(/[「“"]([^」”"]+)[」”"]/g)].map((m) => m[1]);
  const wants = quoted.length ? quoted : [req.intent];
  let best: { idx: number; score: number } | null = null;
  for (const line of req.tree.split(/\r?\n/)) {
    const idx = /^\[(\d+)\]/.exec(line);
    if (!idx || !/ click\b/.test(line)) continue;
    const text = /"([^"]*)"/.exec(line.replace(/ desc="[^"]*"/, ""))?.[1] ?? "";
    const desc = / desc="([^"]*)"/.exec(line)?.[1] ?? "";
    for (const w of wants) {
      const score = text === w || desc === w ? 100 : text.includes(w) || desc.includes(w) ? 50 : 0;
      if (score > 0 && (!best || score > best.score)) best = { idx: Number(idx[1]), score };
    }
  }
  return best
    ? { node: best.idx, x: null, y: null, found: true, confidence: best.score >= 100 ? 0.95 : 0.7, reason: `stub 按文字匹配到 [${best.idx}]`, costCny: 0, model: "stub" }
    : { node: null, x: null, y: null, found: false, confidence: 0, reason: "stub 没找到", costCny: 0, model: "stub" };
}

export async function locate(router: Router, req: LocateRequest): Promise<LocateResult> {
  if (!req.intent.trim()) throw new Error("locate needs an intent");
  if (router.route("locate").provider === "stub") return stubLocate(req);
  if (!router.configured("locate")) {
    return { node: null, x: null, y: null, found: false, confidence: 0, reason: "手机操作的定位模型还没配置 API Key", costCny: 0 };
  }
  const { model, route } = router.model("locate");
  const content: Array<{ type: "text"; text: string } | { type: "image"; image: string; mediaType: string }> = [
    { type: "text", text: buildPrompt(req) },
  ];
  if (route.screenshots !== false && req.screenshotB64) content.push({ type: "image", image: req.screenshotB64, mediaType: req.screenshotMime ?? "image/png" });
  const jsonMode = route.json;
  const res = await streamJson({
    model,
    system: livePrompt("LOCATE_SYSTEM", SYSTEM),
    messages: [{ role: "user", content }],
    ...(jsonMode === "none" ? {} : { output: Output.object({ schema: Answer }) }),
    temperature: 0,
  });
  const usage = {
    inputTokens: res.usage?.inputTokens,
    outputTokens: res.usage?.outputTokens,
    cachedTokens: res.usage?.inputTokenDetails?.cacheReadTokens,
  };
  const answer = parseAnswer(res.text);
  return { ...sanitize(answer, req, treeIndices(req.tree)), costCny: cost(route.price, usage), model: route.model, usage };
}
