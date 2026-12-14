import { complete, type Context, type Model } from "@mariozechner/pi-ai";
import type { ClientResult, ModelClient, ModelRequest } from "./client.ts";
import type { EndpointConfig, RoleConfig } from "./config.ts";
import { redact } from "./router.ts";

/**
 * pi-ai 适配层：内核里唯一使用 pi 的地方（方案第 9 节，依赖规则 kernel-no-pi）。
 * 目前只接 OpenAI 兼容接口（用户选择）；其他协议以后在这里加。
 */
export function piClient(endpoint: EndpointConfig, role: RoleConfig): ModelClient {
  const model: Model<"openai-completions"> = {
    id: role.model,
    name: role.model,
    api: "openai-completions",
    provider: "openai-compatible",
    baseUrl: endpoint.baseUrl,
    reasoning: false,
    input: role.vision ? ["text", "image"] : ["text"],
    cost: { input: role.price?.input ?? 0, output: role.price?.output ?? 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: role.maxTokens,
  };
  return {
    async complete(req: ModelRequest, signal: AbortSignal): Promise<ClientResult> {
      const context: Context = {
        systemPrompt: req.system,
        messages: [
          {
            role: "user",
            timestamp: Date.now(),
            content: req.parts.map((p) => (p.type === "text" ? { type: "text" as const, text: p.text } : { type: "image" as const, data: Buffer.from(p.data).toString("base64"), mimeType: p.mimeType })),
          },
        ],
      };
      const msg = await complete(model, context, { apiKey: endpoint.apiKey, signal, ...(req.maxTokens ? { maxTokens: req.maxTokens } : {}) });
      const text = msg.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("");
      const failed = msg.stopReason === "error" || msg.stopReason === "aborted";
      // 会先“思考”的模型，思考也占 maxTokens；思考太长时正文还没输出就被截断（真机裁判发现）
      const truncated = msg.stopReason === "length" && text.trim() === "";
      return {
        text,
        error: failed ? redact(msg.errorMessage ?? msg.stopReason, endpoint.apiKey) : truncated ? `输出被截断（maxTokens=${role.maxTokens} 不够，可能被思考过程用完），请调大该角色的 maxTokens` : null,
        tokens: { input: msg.usage.input, output: msg.usage.output },
        cost: msg.usage.cost.total,
      };
    },
  };
}
