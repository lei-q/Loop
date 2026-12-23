import type { AiSkill, SkillUsage } from "../../api";

export const HEAT_HINT = "按近 30 天调用次数计算热度，1–3 次为低频，4–11 次为常用，12 次及以上为高频。";

export function heat({ calls30d }: SkillUsage) {
  if (calls30d >= 12) return { level: 3, label: "高频" };
  if (calls30d >= 4) return { level: 2, label: "常用" };
  if (calls30d > 0) return { level: 1, label: "低频" };
  return { level: 0, label: "暂无调用" };
}

export function needsReview({ enabled, usage }: AiSkill) {
  return enabled && !!usage && usage.calls30d === 0 && usage.idleDays >= 30;
}
