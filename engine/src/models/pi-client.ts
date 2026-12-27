import { stream, type Context, type Model } from "@mariozechner/pi-ai";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ClientResult, ModelClient, ModelRequest } from "./client.ts";
import type { EndpointConfig, RoleConfig } from "./config.ts";
import { redact } from "./router.ts";
import { Attempts, lensActive, lensRequest, withLens } from "../../../shared/lens.ts";

type Attempt = { role: ModelRequest["role"]; protocol: string; requests: Attempts };
const active = new AsyncLocalStorage<Attempt>();
let installed = false;

// This version of pi doesn't expose a fetch option. Only the standalone engine
// installs the adapter. ALS limits it to the SDK request, including SDK retries.
export function observeEngineTransport() {
  if (installed) return;
  const transport = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const attempt = active.getStore();
    if (!attempt || !init?.body) return transport(input, init);
    return attempt.requests.send(attempt.protocol, transport, input, init, attempt.role);
  }) as typeof fetch;
  installed = true;
  return () => {
    globalThis.fetch = transport;
    installed = false;
  };
}

/**
 * pi-ai 适配层：内核里唯一使用 pi 的地方（方案第 9 节，依赖规则 kernel-no-pi）。
 */
export function piClient(endpoint: EndpointConfig, role: RoleConfig): ModelClient {
  const anthropic = endpoint.protocol === "anthropic";
  const auth = endpoint.auth ?? (anthropic ? "x-api-key" : "bearer");
  // 两个 SDK 都用 null 删除自动添加的鉴权头（含环境变量）；pi 透传但类型只声明了 string。
  const headers: Record<string, string | null> = {
    Authorization: auth === "bearer" ? `Bearer ${endpoint.apiKey}` : null,
    "x-api-key": auth === "x-api-key" ? endpoint.apiKey : null,
  };
  if (endpoint.appId) headers["X-OneCloud-App"] = endpoint.appId;
  const model: Model<"openai-completions" | "anthropic-messages"> = {
    id: role.model,
    name: role.model,
    api: anthropic ? "anthropic-messages" : "openai-completions",
    provider: anthropic ? "anthropic" : "openai-compatible",
    baseUrl: endpoint.baseUrl,
    reasoning: false,
    input: role.vision ? ["text", "image"] : ["text"],
    cost: { input: role.price?.input ?? 0, output: role.price?.output ?? 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: role.maxTokens,
  };
  return {
    async complete(req: ModelRequest, signal: AbortSignal): Promise<ClientResult> {
      // Background learning and revalidation can also run outside run.start.
      if (lensActive()) return complete(req, signal);
      return withLens("engine", {}, () => complete(req, signal));
    },
  };
  async function complete(req: ModelRequest, signal: AbortSignal): Promise<ClientResult> {
    const context: Context = {
      systemPrompt: req.system,
      messages: [
        {
          role: "user",
          timestamp: Date.now(),
          content: req.parts.map((p) =>
            p.type === "text"
              ? { type: "text" as const, text: p.text }
              : { type: "image" as const, data: Buffer.from(p.data).toString("base64"), mimeType: p.mimeType },
          ),
        },
      ],
    };
    // 各角色都发流式请求；规划和裁判只消费最终消息，不能在分片上执行动作。
    const requests = new Attempts();
    const send = async () => {
      const events = stream(model, context, {
        onPayload(payload) {
          if (!anthropic && req.decisionSchema && (endpoint.json === "object" || endpoint.json === "schema")) {
            const format = endpoint.json === "schema"
              ? { type: "json_schema", json_schema: { name: "phone_action", schema: req.decisionSchema } }
              : { type: "json_object" };
            payload = { ...payload as object, response_format: format };
          }
          if (!installed) requests.current = lensRequest(payload, model.api, req.role);
          return payload;
        },
        apiKey: endpoint.apiKey,
        headers: headers as Record<string, string>,
        signal,
        ...(req.maxTokens ? { maxTokens: req.maxTokens } : {}),
      });
      if (req.onDecisionText) {
        let text = "";
        for await (const event of events) {
          if (event.type !== "text_delta" || text.length >= 8192 || signal.aborted) continue;
          text += event.delta;
          if (event.delta.includes("}")) req.onDecisionText(text);
        }
      }
      return events.result();
    };
    const msg = await (
      installed && lensActive() ? active.run({ role: req.role, protocol: model.api, requests }, send) : send()
    ).catch((error) => {
      requests.current?.finish("error");
      throw error;
    });
    const text = msg.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("");
    const failed = msg.stopReason === "error" || msg.stopReason === "aborted";
    const u = msg.usage;
    if (requests.current?.call.stop === "pending") {
      requests.current.finish(msg.stopReason, text, {
        input: u.input + u.cacheRead + u.cacheWrite,
        output: u.output,
        cached: u.cacheRead,
      });
    }
    // stopReason=length 就是被截断：可能是思考把额度用完（正文为空），也可能是正文太长写了半截 JSON
    // （真机 xhs.list_notes：半截 JSON 被当成正常输出，解析失败后反复重问、31 次调用空耗）。两种都要交给路由翻倍重试。
    const truncated = msg.stopReason === "length";
    const effectiveMaxTokens = req.maxTokens ?? role.maxTokens;
    return {
      text,
      error: failed
        ? redact(msg.errorMessage ?? msg.stopReason, endpoint.apiKey)
        : truncated
          ? `输出被截断（maxTokens=${effectiveMaxTokens} 不够：思考或正文过长），请调大该角色的 maxTokens`
          : null,
      tokens: { input: msg.usage.input, output: msg.usage.output },
      cost: msg.usage.cost.total,
    };
  }
}
