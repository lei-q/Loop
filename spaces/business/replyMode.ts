import type { ConversationScreen } from "../sdk";
import { handoffReason } from "./live";

export const replyModes = { manual:"手动回复", smart:"Loop 判断", draft:"自动起草" };
export type ReplyMode = keyof typeof replyModes;
export const defaultModeKey = "loop.business.defaultReply.v1";

export function defaultReplyMode():ReplyMode {
  const value = localStorage.getItem(defaultModeKey);
  return value==="smart" || value==="draft" ? value : "manual";
}

// This decision runs locally, before any model request. It never grants permission to send.
export function replyDecision(mode:ReplyMode, lines:ConversationScreen["lines"], empty:boolean) {
  if (mode==="manual") return { draft:false, hint:"只在你点击起草时使用模型" };
  const tail=lines[lines.length-1];
  if (!tail || tail.side!=="other") return { draft:false, hint:"等待对方新消息" };
  if (!empty) return { draft:false, hint:"手机已有草稿，暂不起草" };
  if (mode==="draft") return { draft:true, hint:"Loop 起草，由你发送" };
  const turn=lines.slice(lines.map(line=>line.side).lastIndexOf("me")+1);
  const reason=handoffReason(turn);
  if (reason) return { draft:false, hint:reason+"，由你处理" };
  const message=tail.text.trim();
  const request=/[?？]|吗[呀呢啊。！!]*$|请问|可否|能否|能不能|可以不可以|如何|怎么|哪[个些里种]|多久|多少|什么|麻烦|请帮|帮我|发[个一下份]|想了解|想看看|需要一|能发|有没有|\b(?:can you|could you|please|how|what|when|where)\b/i;
  return request.test(message)
    ? { draft:true, hint:"对方有问题或请求，建议起草" }
    : { draft:false, hint:"未发现明确请求，暂不起草" };
}
