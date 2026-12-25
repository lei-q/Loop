import { streamText, type TextStreamPart, type ToolSet } from "ai";
import { withRetry } from "./retry";
import { Attempts, lensActive, lensResult } from "../../shared/lens";
import { sdkAttempts } from "./lens";

type Options = Parameters<typeof streamText>[0];
type Part = TextStreamPart<ToolSet>;

/** 每次调用独立消费完整事件流。只保留最后一步正文，用量则涵盖所有工具轮次。 */
export async function collectStream(options: Options, observe?: (part: Part) => void) {
  if (!lensActive()) return consume(options, observe);
  const attempts = new Attempts();
  return sdkAttempts.run(attempts, async () => {
    try {
      return await consume(options, observe, attempts);
    } finally {
      if (attempts.current?.call.stop === "pending") attempts.current.finish(options.abortSignal?.aborted ? "aborted" : "error");
    }
  });
}

async function consume(options: Options, observe?: (part: Part) => void, attempts?: Attempts) {
  const result = streamText({
    ...options,
    maxRetries: 0,
    // 错误事件在下面透传给外层重试逻辑，不让 SDK 再打印一份请求。
    onError: () => {},
  });
  let text = "";
  for await (const part of result.stream) {
    if (part.type === "error") throw part.error;
    if (part.type === "abort") throw new Error("模型调用已取消");
    if (part.type === "start-step") text = "";
    if (part.type === "text-delta") text += part.text;
    if (attempts?.current) {
      if (part.type === "tool-call") attempts.current.decision(part.toolCallId, part.toolName, part.input);
      if (part.type === "tool-result") lensResult(part.toolCallId, part.output, false);
      if (part.type === "tool-error" || part.type === "tool-output-denied") lensResult(part.toolCallId, undefined, true);
      if (part.type === "finish-step") {
        const u = part.usage;
        attempts.current.finish(part.finishReason, text, { input: u.inputTokens, output: u.outputTokens, cached: u.inputTokenDetails?.cacheReadTokens });
      }
    }
    observe?.(part);
    if (part.type === "finish") {
      const { finishReason, totalUsage: usage } = part;
      if (finishReason !== "stop" && finishReason !== "length" && !(options.tools && finishReason === "tool-calls")) {
        throw new Error(`模型没有正常结束（${finishReason}）`);
      }
      return { text, usage, finishReason };
    }
  }
  throw new Error("模型连接中断，未收到结束标记");
}

/** 单次结构化任务不执行工具。重试覆盖读流阶段，失败尝试的片段不会混入下一次。 */
export async function streamJson(options: Options, { allowTruncated = false } = {}) {
  const res = await withRetry(() => collectStream(options));
  if (res.finishReason === "length") {
    if (allowTruncated) return res;
    throw new Error("模型这次没有返回完整的内容（输出太长被截断）");
  }
  if (!res.text.trim()) throw new Error("模型这次没有返回内容");
  return res;
}
