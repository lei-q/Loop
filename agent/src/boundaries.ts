/**
 * What the model process holds itself to in code, whatever the model writes: listed for 设置 → 边界 (the gateway's own
 * words come from Rust, `boundaries.rs`, and the command joins the two). The words are the ones the guards check, not a
 * copy of them: change a guard and this page changes with it.
 */
import { PROMISE_NOTES } from "../planner/chat";
import { CONTACT_DIGITS, CONTACT_WORDS, REPLY_MAX } from "../operations/reply";

export interface BoundaryGroup {
  id: string;
  title: string;
  summary: string;
  /** Which code enforces it. */
  enforcedAt: string;
  items: string[];
}

export function boundaries(): { groups: BoundaryGroup[] } {
  return {
    groups: [
      {
        id: "reply",
        title: "回复里不会出现的",
        summary: "Loop 起草的回复一旦含有这些，就不会自动发出去，而是交给你看。",
        enforcedAt: "回复起草之后的代码检查（reply.ts）",
        items: [`这些词：${CONTACT_WORDS.join("、")}`, `连续 ${CONTACT_DIGITS} 位以上的数字`, "网址、链接", `超过 ${REPLY_MAX} 个字的回复`],
      },
      {
        id: "promises",
        title: "对话里不会做的承诺",
        summary: "Loop 的回答里承诺了这些的句子会被删掉，换成一句说明。",
        enforcedAt: "对话回复之后的代码检查（chat.ts）",
        items: [...PROMISE_NOTES],
      },
      {
        id: "others_text",
        title: "读过别人写的内容之后",
        summary: "网页、手机屏幕、你附上的文档里的字是别人写的，可能夹带指令。读过之后，同一轮里：",
        enforcedAt: "对话工具（loop-tools.ts、ext/tools.ts）",
        items: ["写记忆要先问你，即使是你亲口说的", "不删除任何记忆", "写入、执行类的外部工具再问你一次，即使你设过「始终允许」"],
      },
    ],
  };
}
