import { z } from "zod";

export const Decision = z.object({
  scene: z.string().min(2).max(16).describe("可重复的具体任务，简短稳定，如「汇报账号数据」，不含时间和「时」"),
  axis: z.enum(["格式", "排序", "重点", "语气", "语言", "篇幅", "应用"]),
  option: z.string().min(2).max(16).describe("用户原话中主动选定的选项，保留排序方向等限制，如「表格」「互动率从高到低」"),
});

export const decisionGuide = "只记录用户在本次任务中主动选定、下次同场景可沿用的具体选项。如「这份数据用表格给我」对应 " +
  '{"scene":"汇报账号数据","axis":"格式","option":"表格"}。相同场景沿用同一个短语。' +
  "排除用户画像、用户自己发言的长短或速度、配合解锁亮屏、点头确认、重试、权限、敏感信息、否定和没有明确选项的情况。";
