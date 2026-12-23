/**
 * Check a model configuration without touching a phone:
 *   bun src/check.ts            # uses the 看屏幕 route from ~/.loop/settings.json
 * Sends a tiny fixed screen (Xiaohongshu bottom bar) and asks for 「我」. Prints the route
 * (without keys), the answer, latency, tokens and cost.
 */
import { locate } from "../phone/locate";
import { Router } from "../models/router";

(globalThis as any).AI_SDK_LOG_WARNINGS = false;
const router = new Router();
const info = router.describe("locate");
console.log("route:", JSON.stringify({ provider: info.provider, model: info.model, protocol: info.protocol, json: info.json, baseURL: info.baseURL, configured: info.configured }));
if (!info.configured) {
  console.error("手机操作的定位模型还没配置好：请检查 设置 → 用哪个模型 → 手机操作，或单独配置的 locate 模型");
  process.exit(1);
}
const tree = [
  '[52] ViewGroup desc="首页" (144,2492) click selected',
  '[54] ViewGroup #index_store desc="市集" (432,2492) click',
  '[56] RelativeLayout desc="发布" (720,2492) click',
  '[57] ViewGroup desc="消息，5条未读" (1008,2492) click',
  '[60] ViewGroup desc="个人中心" (1296,2492) click',
].join("\n");
const t0 = performance.now();
try {
  const r = await locate(router, { intent: "底部导航最右边的「我」", tree, screenW: 1440, screenH: 2560, runId: "check" });
  const ms = Math.round(performance.now() - t0);
  console.log("answer:", JSON.stringify({ found: r.found, node: r.node, x: r.x, y: r.y, confidence: r.confidence, reason: r.reason }));
  console.log(`latency: ${ms}ms  tokens: in ${r.usage?.inputTokens ?? "?"} (cached ${r.usage?.cachedTokens ?? 0}) / out ${r.usage?.outputTokens ?? "?"}  cost: ¥${r.costCny.toFixed(5)}`);
  if (info.price.input === 0) console.log(`提示：没设置 ${info.model} 的价格，花费按 0 计。可在 设置 → 用哪个模型 里填价格（元/百万 tokens）`);
  console.log(r.found && r.node === 60 ? "OK：找到了正确的元素 [60]" : "注意：没有选中预期的 [60]");
} catch (e) {
  console.error("调用失败：", e instanceof Error ? e.message : e);
  process.exit(1);
}
