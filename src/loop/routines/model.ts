export const pure = "sma.xhs/base/xhs_ces_nurturing";
export const titles = {
  check: "账号巡检",
  browse: "浏览内容",
  reply: "评论处理",
  stats: "作品数据",
  review: "运营复盘",
  profile: "同步资料",
};
export type Key = keyof typeof titles;
export const keys = Object.keys(titles) as Key[];
export type Job = {
  id: string;
  skill: string;
  schedule: string;
  enabled: boolean;
  trust: string;
  params: Record<string, unknown> | null;
};
export type Row = {
  id: string;
  phone: string;
  handle: string;
  platform: string;
  topic: string;
  goal?: string;
  status: string;
  jobs: Job[];
  review: {
    enabled: boolean;
    revision: number;
    hours: number;
    collect: boolean;
    reason: string;
    sunday?: boolean;
  } | null;
  hold: { jobs: Job[]; review: number | null; until: number | null };
};
export type Board = { rows: Row[]; activity: [string, number][] };
export type Rule = { schedule: string; seconds?: number; count?: number; topics?: string[] };
export type Rules = Partial<Record<Key, Rule>>;
export type Template = { name: string; rules: Rules };
export type Patch = Partial<Record<Key, Rule | null>>;
export type Mode = "edit" | "pause" | "resume" | "week";
export type Edit = Rule & { skill: string; enabled: boolean };
export type Change = { before: Row; edits: Edit[]; mode: Mode; until?: number };
export type Draft = {
  ids: string[];
  recommendation?: boolean;
  workloadOnly?: boolean;
  sevenDays?: boolean;
  mode?: Mode;
  patch?: Patch;
  perRow?: Record<string, Patch>;
  title?: string;
  text?: string;
  newTemplate?: boolean;
  expand?: Key;
  saveDefault?: string;
  template?: Template;
  note?: string;
};
export const defaults: Record<Key, Rule> = {
  check: { schedule: "at 09:00" },
  browse: { schedule: "at 12:00,18:00", seconds: 900 },
  stats: { schedule: "at 22:00", count: 10 },
  reply: { schedule: "every 2h", count: 20 },
  review: { schedule: "168" },
  profile: { schedule: "at 09:00" },
};
export const presets: Template[] = [
  {
    name: "新号培养",
    rules: {
      browse: { schedule: "at 09:30,14:00,19:30", seconds: 600 },
      stats: defaults.stats,
    },
  },
  {
    name: "常规运营",
    rules: {
      browse: defaults.browse,
      stats: defaults.stats,
      review: defaults.review,
    },
  },
  { name: "仅做监测", rules: { stats: defaults.stats, profile: defaults.profile } },
];
export function capabilities(platform: string): Key[] {
  if (platform === "xhs") return ["browse", "stats", "review"];
  return ["douyin", "bilibili", "kuaishou", "weibo"].includes(platform) ? ["profile"] : [];
}
export function keyOf(skill: string): Key {
  if (skill.endsWith(".profile_sync")) return "profile";
  if (skill === "xhs.morning_check") return "check";
  if (skill === "xhs.read_stats") return "stats";
  if (skill === "xhs.reply_comments") return "reply";
  if (skill === "review") return "review";
  return "browse";
}
export function jobs(r: Row, k: Key) {
  return r.jobs.filter((j) => keyOf(j.skill) === k && j.schedule !== "manual");
}
export function active(r: Row, k: Key) {
  return k === "review" ? !!r.review?.enabled : jobs(r, k).some((j) => j.enabled);
}
export function paused(r: Row) {
  return !!(r.hold.jobs.length || r.hold.review);
}
export function blocked(r: Row) {
  return ["bad", "paused"].includes(r.status);
}
export function portable(j: Job): Rule {
  const k = keyOf(j.skill),
    rule: Rule = { schedule: j.schedule };
  if (k === "browse" && !j.params?.follow) rule.seconds = Number(j.params?.run_seconds || 600);
  if (k === "stats") rule.count = Number(j.params?.notes || 10);
  if (k === "reply") rule.count = Number(j.params?.limit || 20);
  return rule;
}
export function copy(r: Row): Template {
  const rules: Rules = {};
  for (const j of r.jobs)
    if (capabilities(r.platform).includes(keyOf(j.skill)) && j.schedule !== "manual" && (j.enabled || r.hold.jobs.some((x) => x.id === j.id)))
      rules[keyOf(j.skill)] = portable(j);
  if (r.review?.enabled || r.hold.review) rules.review = { schedule: String(r.review!.hours) };
  return { name: r.handle, rules };
}
export function planName(r: Row, templates: Template[]) {
  const rules = copy(r).rules;
  if (!Object.keys(rules).length)
    return r.jobs.some((j) => j.schedule !== "manual") || r.review ? "已停用" : "未设置";
  return (
    templates.find((t) =>
      capabilities(r.platform).every((k) => {
        const a = rules[k],
          b = t.rules[k];
        return (
          a?.schedule === b?.schedule && a?.count === b?.count && (k !== "browse" || a?.seconds === b?.seconds)
        );
      }),
    )?.name ?? "自定义"
  );
}
export function asPatch(t: Template): Patch {
  return Object.fromEntries(keys.map((k) => [k, t.rules[k] ?? null]));
}
export function current(r: Row, k: Key): Rule | undefined {
  if (k === "review") return r.review ? { schedule: String(r.review.hours) } : undefined;
  const list = jobs(r, k);
  const j = list.find((j) => j.enabled) ?? list[0];
  return j ? portable(j) : undefined;
}
export function topicList(r: Row) {
  return r.topic
    .split(/[、,，;；\n]/)
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 3);
}
export function valid(k: Key, v: Rule) {
  if (k === "review") return ["12", "24", "48", "72", "168"].includes(v.schedule);
  if (v.count !== undefined && (!Number.isInteger(v.count) || v.count < 1 || v.count > 50)) return false;
  if (v.seconds !== undefined && (!Number.isInteger(v.seconds) || v.seconds < 10 || v.seconds > 1800))
    return false;
  if (v.topics && (v.topics.length > 3 || v.topics.some((t) => t.length > 100))) return false;
  const m = v.schedule.match(/^every ([1-9]\d*)([mh])(?: jitter \d+[mh])?$/);
  return m
    ? +m[1] * (m[2] === "h" ? 60 : 1) <= 10080
    : /^at (?:[01]\d|2[0-3]):[0-5]\d(?:,(?:[01]\d|2[0-3]):[0-5]\d)*(?: jitter \d+[mh])?$/.test(v.schedule);
}
function editRule(r: Row, k: Key, v: Rule, j?: Job): Edit {
  const skill = {
    check: "xhs.morning_check",
    stats: "xhs.read_stats",
    reply: "xhs.reply_comments",
    review: "review",
    profile: r.platform + ".profile_sync",
    browse: topicList(r).length ? "xhs.warmup" : pure,
  }[k];
  const e: Edit = { ...v, skill: j?.skill ?? skill, enabled: true };
  if (k === "browse") {
    if (!j && !v.topics && topicList(r).length) e.topics = topicList(r);
    if (e.topics?.length) e.skill = "xhs.warmup";
    if (j?.params?.follow) delete e.seconds;
  }
  return e;
}
export function hasTopic(j: Job) {
  return (
    j.skill === "xhs.warmup" &&
    !!(String(j.params?.topics ?? "").trim() || j.params?.like === true || j.params?.follow === true)
  );
}
export function compile(r: Row, d: Draft, until?: number): Change {
  const mode = d.mode ?? "edit";
  const patch = { ...d.perRow?.[r.id], ...d.patch };
  const edits: Edit[] = [];
  // 旧任务仍可停用，不能再从模板创建或重新启用。
  const available = capabilities(r.platform);
  for (const k of keys) {
    if (!available.includes(k) && !((k === "check" || k === "reply") && (mode === "pause" || (mode === "week" && k === "reply") || patch[k] === null))) continue;
    let v = patch[k];
    if (mode === "pause") v = null;
    if (mode === "week" && paused(r)) continue;
    if (mode === "week") v = k === "reply" || k === "browse" ? null : undefined;
    if (mode === "resume") {
      if (k === "review" && r.hold.review)
        edits.push({ skill: "review", schedule: String(r.review!.hours), enabled: true });
      for (const j of r.hold.jobs.filter((j) => keyOf(j.skill) === k))
        edits.push({ skill: j.skill, schedule: j.schedule, enabled: true });
      continue;
    }
    if (v === undefined) continue;
    if (k === "review") {
      if (
        v &&
        (!r.review?.enabled ||
          +v.schedule !== r.review.hours ||
          (v.schedule === "168" && !r.review.sunday && !!d.template))
      )
        edits.push(editRule(r, k, v));
      if (!v && (r.review?.enabled || (mode === "edit" && r.hold.review && r.review)))
        edits.push({ skill: "review", enabled: false, schedule: String(r.review.hours) });
      continue;
    }
    const list = jobs(r, k);
    if (!v) {
      for (const j of list.filter((j) => j.enabled || (mode === "edit" && r.hold.jobs.some((x) => x.id === j.id))))
        edits.push({ skill: j.skill, enabled: false, schedule: j.schedule });
      continue;
    }
    const j = list.find((j) => j.enabled) ?? list[0] ?? r.jobs.find((j) => keyOf(j.skill) === k);
    const e = editRule(r, k, v, j);
    if (
      !j?.enabled ||
      j.schedule !== e.schedule ||
      (e.count != null && portable(j).count !== e.count) ||
      (e.seconds != null && portable(j).seconds !== e.seconds) ||
      e.topics
    )
      edits.push(e);
  }
  return { before: r, mode, edits, until: mode === "week" ? until : undefined };
}
export function newRow(platform: string): Row {
  return {
    id: "",
    platform,
    handle: "新账号",
    phone: "",
    topic: "",
    status: "new",
    jobs: [],
    review: null,
    hold: { jobs: [], review: null, until: null },
  };
}
