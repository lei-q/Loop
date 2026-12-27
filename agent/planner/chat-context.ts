import { fileMethodIds, scheduleIntent } from "../skills/task-methods";
import { launchOnly } from "../phone/phone-target";
import type { ChatRequest } from "./chat";
import type { HarnessTool } from "./harness";
import { jsonSchema } from "./harness";

export type Mode = "answer" | "launch" | "account" | "metrics" | "writing" | "full";

/** Select only the initial working set. Ambiguous actions, hooks keep full routing. */
export function contextMode(r: ChatRequest): Mode {
  const last = r.messages.at(-1);
  if (
    r.goalMode ||
    !last ||
    last.role !== "user" ||
    r.wake ||
    r.plan?.trim() ||
    r.aiSkills?.length ||
    r.hooks?.length
  )
    return "full";
  if (r.sma?.metricsScope && r.sma.ready && !r.sma.repeating && !r.attachments?.length) return "metrics";
  if (r.sma || r.attachments?.length || last.text.includes("【关联资料")) return "full";
  const q = last.text
    .replace(/^@\S+\s+/, "")
    .trim()
    .replace(/[。！？!?]+$/u, "");
  if (launchOnly(q, r.phones?.flatMap(p => p.apps ?? []))) return "launch";
  const question = q.replace(/^请问[，,]?\s*/, "");
  if (/^你(?:是谁(?:[，,]能做什么)?|能做什么|有什么功能|(?:用的?)?是?什么模型)$/.test(question)) return "answer";
  // Match the whole question so an extra action keeps its normal tools and handoff rules.
  const status = question.replace(/^(?:请)?(?:帮我)?(?:看看|看下|查下|查询|查看|查一下|看一下)?/, "");
  const device = status.replace(/^(?:这部|这台|我的)?手机(?:现在|目前)?的?/, "");
  const hasDevice = device !== status || r.mentions?.some(m => m.kind === "phone");
  if (/^(?:(?:剩余)?电量(?:还?[有剩]多少|是多少|多少|呢)?|还?[有剩]多少电量?)$/.test(device)) return "answer";
  if (hasDevice && /^(?:电池|存储空间|存储|网络|型号|系统版本|在线|在不在线|充电|装了哪些应用|装了哪些app)(?:还?[有剩]多少|怎么样|是多少|多少|了吗|吗|呢)?$/i.test(device))
    return "answer";
  if (/^(你好|嗨|在吗|谢谢|多谢|什么意思|怎么回事|解释一下|什么原因|原因是什么|出什么问题了|刚才发生了什么)$/.test(q))
    return "answer";
  // Short requests to explain the preceding reply get the same stable prompt across phrasings.
  // Keep mixed requests and complex analyses on the complete path.
  if (
    q.length <= 120 &&
    !/帮我|然后|顺便|同时|接着|并且|请再|分析|研究|搜索|对比|详细|方案/.test(q) &&
    (/^(为什么|为何|怎么会|能解释|可以解释|请解释|解释一下|刚才为什么)/.test(q) ||
      /(?:是什么意思|是什么原因|为什么会这样|是怎么回事|怎么理解)$/.test(q))
  )
    return "answer";
  if (
    /^(?:帮我|请)?(?:看一下|看看|查一下|分析一下)?(?:这个号|这个账号|账号|当前账号|我的账号)?(?:现在|今天|最近|目前|最新)?(?:的)?(?:数据|粉丝数?|表现|作品数据|运行记录|运行情况|状态|指标|涨粉情况)(?:如何|呢|怎么样|怎样|是多少|有多少|正常吗)?$/.test(
      q,
    )
  )
    return "account";
  if (fileMethodIds(q).length || scheduleIntent.test(q)) return "full";
  if (
    /^(请|帮我|给我|请帮我)?(写|改写|润色|起草|优化文案|改稿|想几个选题)/.test(q) &&
    !/发布|定时|手机|搜索|上网|发送|记住|设置|执行|安排|安装|人设|计划|流程|技能/.test(q)
  )
    return "writing";
  return "full";
}

/** Count provider-facing text and schemas once, not image bytes or raw credentials. Token usage
 * is supplied separately by the provider and covers all model calls in this turn. */
export function contextStats(
  mode: Mode,
  system: string,
  prompt: string,
  history: unknown[],
  tools: Pick<HarnessTool, "name" | "description" | "schema" | "jsonSchema">[],
) {
  let toolChars = 0;
  for (const t of tools) {
    toolChars += JSON.stringify({
      name: t.name,
      description: t.description,
      parameters: t.jsonSchema ?? jsonSchema(t.schema),
    }).length;
  }
  return {
    mode,
    systemChars: system.length,
    promptChars: prompt.length,
    historyChars: JSON.stringify(history).length,
    toolCount: tools.length,
    toolChars,
  };
}
