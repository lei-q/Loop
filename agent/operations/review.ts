import { livePrompt } from "../../shared/live-prompts";
import { isStepCount, tool } from "ai";
import { z } from "zod";
import { collectStream } from "../models/model-stream";
import { cost, type Router } from "../models/router";
import { webTools } from "../research/web";
import { findingSchema, withMetrics } from "./research";
import { reviewPolicy } from "../prompts/review";

export interface ReviewRequest {
  facts: unknown;
  context: unknown;
  web: boolean;
  methods: { id: string; description: string; instructions: string; references: Record<string,string> }[];
}

const resultSchema = z.object({
  summary: z.string().trim().min(1).max(800),
  finding: findingSchema.nullish(),
  idea: z.string().trim().min(1).max(180).nullish(),
});

export async function analyzeAccount(router: Router, req: ReviewRequest) {
  const {model, route} = router.model(router.configured("chat") ? "chat" : "reply");
  const used = new Set<string>();
  const urls = new Set<string>();
  const methods = new Map(req.methods.map(m => [m.id, m]));
  const tools = {
    use_skill: tool({
      description: "按本次复盘问题选择适用方法。",
      inputSchema: z.object({ id:z.string() }),
      execute: async ({id}) => {
        const method = methods.get(id);
        if (!method) return {error:"技能不可用"};
        used.add(id);
        return {instructions:method.instructions, files:Object.keys(method.references)};
      },
    }),
    skill_file: tool({
      description: "按需读取该方法的参考资料。",
      inputSchema: z.object({id:z.string(),path:z.string()}),
      execute: async ({id,path}) => {
        const files = methods.get(id)?.references;
        return used.has(id) && files && Object.hasOwn(files,path) ? files[path] : "请先选用方法并核对文件名";
      },
    }),
    ...(req.web ? webTools(["web_search","fetch_page"], {web_search:2,fetch_page:2},urls) : {}),
  };
  const res = await collectStream({
    model, tools, stopWhen:isStepCount(7), maxOutputTokens:2000, abortSignal:AbortSignal.timeout(80_000),
    system: [livePrompt("reviewPolicy", reviewPolicy), JSON.stringify(z.toJSONSchema(findingSchema)),
      ...req.methods.map(m=>m.id+" · "+m.description)].join("\n"),
    prompt: JSON.stringify({facts:withMetrics(req.facts),context:req.context}),
  });
  const usage = {inputTokens:res.usage.inputTokens,outputTokens:res.usage.outputTokens,
    cachedTokens:res.usage.inputTokenDetails?.cacheReadTokens};
  const billing = {model:route.model, usage,costCny:cost(route.price,usage),used:[...used],urls:[...urls]};
  try {
    const parsed = resultSchema.parse(JSON.parse(res.text.trim().replace(/^```(?:json)?\s*|\s*```$/g,"")));
    return {...parsed,...billing};
  } catch {
    return {...billing,error:"本次复盘没有返回可核验的结构化结论"};
  }
}
