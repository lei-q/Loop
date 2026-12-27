import { z } from "zod";
import { postRates } from "../../skills/conversation/platforms/xhs/scripts/metrics";

export const findingSchema = z.object({
  question: z.string().trim().min(1).max(180),
  finding: z.string().trim().min(1).max(600).describe("观察事实与待验证解释，说明样本与时间"),
  scope: z.string().trim().min(1).max(200).describe("适用受众、场景和边界"),
  counter: z.string().trim().min(1).max(400).describe("反例、替代解释或证据缺口"),
  next: z.string().trim().min(1).max(400).describe("哪项判断因此改变，接下来做什么或等什么"),
  sources: z.array(z.string().min(1).max(2048)).min(1).max(8)
    .describe("research 视图提供的原始样本 id、已核实手机调研的 errandId、本轮实际读取的网址，或 message 指代用户提供的事实材料。本话题核验过的成片可附 computer_ 编号，须另附用户反馈或实际数据。提问或复查请求本身不能证明结论"),
  reviewDays: z.number().int().min(1).max(90).describe("从最近观察起多少天后复查，时效性强的内容取短周期"),
  previous: z.string().optional().describe("更新已有问题时传当前研究版本 id"),
  experiment: z.string().trim().min(1).max(500).optional().describe("发起试验时记录变量、预测、主指标与分母、基线、窗口和停止条件"),
});

export function withMetrics<T>(input: T): T {
  if (!input || typeof input !== "object") return input;
  let data: T & object = input;
  // Older hosts return only the two counters. A missing counter is not evidence of zero.
  if (!("postsPublishedTotal" in data) && "postsPublishedByLoop" in data && "postsPublishedByPhoneTasks" in data &&
      typeof data.postsPublishedByLoop === "number" && typeof data.postsPublishedByPhoneTasks === "number") {
    data = { ...data, postsPublishedTotal: data.postsPublishedByLoop + data.postsPublishedByPhoneTasks };
  }
  const add = (posts: unknown) => Array.isArray(posts)
    ? posts.map(post => ({ ...post, ...postRates(post) })) : posts;
  if ("recentPosts" in data) return { ...data, recentPosts: add(data.recentPosts) };
  if (!("snapshots" in data) || !Array.isArray(data.snapshots)) return data;
  return { ...data, snapshots: data.snapshots.map(s => ({ ...s, posts: add(s.posts) })) };
}
