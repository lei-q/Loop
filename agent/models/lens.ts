import { AsyncLocalStorage } from "node:async_hooks";
import type { ProviderStreams } from "@earendil-works/pi-ai";
import { Attempts, lensActive } from "../../shared/lens";

export const sdkAttempts = new AsyncLocalStorage<Attempts>();

export function piStream(api: ProviderStreams, ...args: Parameters<ProviderStreams["streamSimple"]>) {
  if (!lensActive()) return api.streamSimple(...args);
  const [model, context, options] = args;
  const attempts = new Attempts();
  const transport = options?.fetch ?? fetch;
  const stream = api.streamSimple(model, context, {
    ...options,
    fetch: ((input, init) => attempts.send(model.api, transport, input, init)) as typeof fetch,
  });
  // result() observes the final event without consuming tokens from the live stream.
  void stream
    .result()
    .then((msg) => {
      const request = attempts.current;
      if (!request || request.call.stop !== "pending") return;
      let text = "";
      for (const part of msg.content) {
        if (part.type === "text") text += part.text;
        if (part.type === "toolCall") request.decision(part.id, part.name, part.arguments);
      }
      const u = msg.usage;
      request.finish(msg.stopReason, text, {
        input: u.input + u.cacheRead + u.cacheWrite,
        output: u.output,
        cached: u.cacheRead,
      });
    })
    .catch(() => attempts.current?.finish("error"));
  return stream;
}
