// Run manually against an explicitly started llama-server on the Loop local endpoint.
import { collectStream } from "../agent/models/model-stream";
import { LOCAL_MODEL_URL, Router } from "../agent/models/router";
import { codexProviderConfig } from "../agent/computer/codex/app-server";

const provider = "loop_local_llamacpp";
const model = process.argv[2] || "local";
const router = new Router({
  providers: { [provider]: { baseUrl: LOCAL_MODEL_URL } },
  models: { chat: { provider, model, protocol: "openai" } },
});
const prompt = "Once upon a time";
const chat = await collectStream({
  model: router.model("chat").model,
  prompt,
  maxOutputTokens: 16,
  abortSignal: AbortSignal.timeout(30000),
});
if (!chat.text.trim()) throw new Error("Local planning model returned no text");
console.log("Loop chat tokens", chat.usage.outputTokens);

const cfg = codexProviderConfig({ id: provider, model, baseUrl: LOCAL_MODEL_URL, apiKey: "local" });
const service = cfg.model_providers[cfg.model_provider];
const response = await fetch(service.base_url + "/" + service.wire_api, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model, input: prompt, max_output_tokens: 16 }),
  redirect: "error",
  signal: AbortSignal.timeout(30000),
});
const reply = await response.json();
if (!response.ok || !reply.usage?.output_tokens) throw new Error("Local Responses API returned no tokens");
console.log("Responses API tokens", reply.usage.output_tokens);
