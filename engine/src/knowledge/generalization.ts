import type { Playbook, PlaybookStep } from "./playbook.ts";

/**
 * 跨 app 同义步骤聚类（P3-4）：**只报告，不合并**。
 *
 * 目的：看出不同 app 里有没有「同一个一步动作」——比如两边都是点「搜索」。
 * 只出候选给人看：一旦自动合并，两个 app 的差异会被抹平，出问题也查不出来；
 * 而且"同义"本身是判断，不是计算。
 */

/** 常见 UI 词的归一（中英、大小写）：只收确定无歧义的。 */
const SYNONYMS: Record<string, string> = {
  搜索: "search",
  search: "search",
  设置: "settings",
  settings: "settings",
  我的: "me",
  me: "me",
  mine: "me",
  首页: "home",
  home: "home",
  消息: "message",
  message: "message",
  返回: "back",
  back: "back",
  发布: "publish",
  publish: "publish",
  关注: "follow",
  follow: "follow",
};

/** 控件文字归一：小写、去空白与常见标点，再查同义词表。 */
function canonical(text: string | undefined): string {
  const clean = (text ?? "").trim().toLowerCase().replace(/[\s·。，,、:：!！?？]/g, "");
  return SYNONYMS[clean] ?? clean;
}

/** 一步的签名：动作 + 归一后的控件文字。没有控件（滑动、返回）只按动作算。 */
export function stepSignature(step: PlaybookStep): string {
  const a = step.action;
  const label = canonical(a.target?.text) || canonical(a.target?.content_desc) || "";
  return `${a.primitive}|${label}`;
}

export interface StepMember {
  app: string;
  playbookId: string;
  template: string;
  /** 第几步（从 1 数，便于人去看）。 */
  step: number;
  /** 原始控件文字（报告里给人看的）。 */
  target: string | null;
}

export interface StepCluster {
  signature: string;
  /** 展示用的名字：取第一个成员里的原始文字。 */
  label: string;
  /** 覆盖了哪些 app（去重）。 */
  apps: string[];
  members: StepMember[];
}

/**
 * 聚类：同签名的步骤归到一起，只保留**跨 app**的候选。
 * 排序按覆盖 app 数、再按成员数——覆盖越广越值得看。
 */
export function clusterSteps(playbooks: Iterable<Playbook>): StepCluster[] {
  const groups = new Map<string, StepCluster>();
  for (const pb of playbooks) {
    if (pb.invalid) continue;
    pb.steps.forEach((step, i) => {
      const signature = stepSignature(step);
      const target = step.action.target?.text ?? step.action.target?.content_desc ?? null;
      const g = groups.get(signature) ?? { signature, label: target ?? step.action.primitive, apps: [], members: [] };
      g.members.push({ app: pb.app, playbookId: pb.id, template: pb.template, step: i + 1, target });
      if (!g.apps.includes(pb.app)) g.apps.push(pb.app);
      groups.set(signature, g);
    });
  }
  return [...groups.values()]
    .filter((g) => g.apps.length >= 2)
    .sort((a, b) => (b.apps.length - a.apps.length) || (b.members.length - a.members.length));
}
