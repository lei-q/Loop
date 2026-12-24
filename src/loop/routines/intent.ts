import {
  active,
  asPatch,
  capabilities,
  copy,
  current,
  defaults,
  type Draft,
  type Key,
  type Patch,
  type Row,
  type Template,
  paused,
  blocked,
  presets,
  type Board,
  jobs,
} from "./model.ts";

const platforms: Record<string, string> = {
  小红书: "xhs",
  抖音: "douyin",
  微博: "weibo",
  快手: "kuaishou",
  哔哩哔哩: "bilibili",
  B站: "bilibili",
};
const taskNames: [RegExp, Key][] = [
  [/浏览|养号|刷推荐/, "browse"],
  [/评论|回评/, "reply"],
  [/巡检|晨检/, "check"],
  [/读数据|作品数据|采集数据/, "stats"],
  [/复盘/, "review"],
  [/同步资料/, "profile"],
];
const hours: Record<string, number> = {
  一: 1,
  两: 2,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  八: 8,
  十: 10,
  十二: 12,
  十五: 15,
  二十: 20,
  三十: 30,
};
function duration(text: string) {
  text = text.replace(/每小时/g, "每1小时").replace(/每\s*(\d+)\s*/g, "每$1");
  const m = text.match(/每(?:隔)?(\d+|[一两二三四五六八十]+)(小时|分钟)/);
  if (m) return "every " + (hours[m[1]] ?? Number(m[1])) + (m[2] === "小时" ? "h" : "m");
  const at = Array.from(text.matchAll(/(上午|下午|早上|晚上|中午|晚|早)?(\d{1,2})(?:[:：](\d{2})|点(半)?)/g));
  if (at.length)
    return (
      "at " +
      at
        .map(
          ([, part, h, m, half]) =>
            String(+h + (/下午|晚|中午/.test(part ?? "") && +h < 12 ? 12 : 0)).padStart(2, "0") +
            ":" +
            (m ?? (half ? "30" : "00")),
        )
        .join(",")
    );
}
export function isRoutine(text: string) {
  return (
    !/为什么|怎么用|怎么样|怎么做|分析一下|有什么|能不能|[?？]|只做一次|现在就|马上执行/.test(text) &&
    (/托管|维护方案|基础维护|方式维护|日常自动维护|默认.{0,8}方案|新号培养|常规运营|互动维护|仅做监测|日常维护|日常安排/.test(
      text,
    ) ||
      (taskNames.some(([re]) => re.test(text)) &&
        /减半|勤一?点|频繁|改为|改成|调到|调整频率|所有新号|所有账号|每隔|每天|每\s*[一两二三四五六0-9]*\s*小时/.test(
          text,
        )))
  );
}
// The parser can only create an editable draft. No model output is executable.
export function intent(
  text: string,
  rows: Row[],
  templates: Template[],
  mentions: string[] = [],
  context?: string,
): Draft {
  const platform = Object.entries(platforms).find(([name]) => text.includes(name))?.[1];
  const named = rows.filter((r) => text.includes(r.handle.replace(/^@/, "")));
  const byName = named.filter(
    (r) => !named.some((o) => o.handle.length > r.handle.length && o.handle.includes(r.handle)),
  );
  const source = byName.find((r) =>
    ["按", "照", "用", "复制", "跟", "按照", "沿用"].some(
      (s) => text.includes(s + r.handle) || text.includes(s + r.handle.replace(/^@/, "")),
    ),
  );
  const explicit = mentions.filter((id) => id !== source?.id);
  const targets = explicit.length ? explicit : byName.filter((r) => r !== source).map((r) => r.id);
  const group = !targets.length && /全部|所有|这几个新号|这批新号/.test(text);
  let selected = rows.filter(
    (r) =>
      (!platform || platform === r.platform) &&
      r !== source &&
      (group
        ? !/新号(?!培养)|新账号/.test(text) ||
          r.status === "new" ||
          copy(r).rules.browse?.schedule === presets[0].rules.browse?.schedule
        : targets.length
          ? targets.includes(r.id)
          : r.id === context),
  );
  if (!group && !mentions.length && new Set(byName.map((r) => r.handle)).size !== byName.length) selected = [];
  const d: Draft = { ids: selected.map((r) => r.id), text, title: "核对托管变更" };
  if (source && byName.filter((r) => r.handle === source.handle).length > 1) {
    return { ...d, ids: [], note: "有多个同名账号，请手动选择来源与目标。" };
  }
  if (source && !Object.keys(copy(source).rules).length) {
    return { ...d, note: "来源账号尚无可复制的日常，请选择其他方案。" };
  }
  const namedTemplate = templates.find((t) => text.includes(t.name));
  const template = source ? copy(source) : namedTemplate;
  if (/以后|默认|今后/.test(text) && /新增|接入|新加|默认/.test(text)) {
    const base = rows.find((r) => r.id === context) ?? byName[0];
    const t = template ?? (base ? copy(base) : undefined);
    return {
      ...d,
      ids: [],
      saveDefault: platform ?? base?.platform ?? "xhs",
      template: t,
      title: "新账号的默认方案",
    };
  }
  if (/这周|本周/.test(text) && /基础维护|只做监测|仅做监测/.test(text)) return { ...d, mode: "week" };
  if (/暂停托管|停止托管|暂停日常/.test(text)) return { ...d, mode: "pause" };
  if (/恢复托管|继续托管|恢复日常/.test(text)) return { ...d, mode: "resume" };
  if (template) {
    const patch = asPatch(template);
    if (/不.{0,4}(评论|回评)|关闭评论/.test(text)) patch.reply = null;
    return { ...d, patch, template };
  }
  const key = taskNames.find(([re]) => re.test(text))?.[1];
  if (key) {
    const perRow: Record<string, Patch> = {};
    for (const r of rows) {
      if (/减半|勤一?点|频繁/.test(text) && !active(r, key)) continue;
      const v = { ...(current(r, key) ?? defaults[key]) };
      const schedule = duration(text);
      if (schedule) v.schedule = schedule;
      if (/勤一?点|频繁|减半/.test(text)) {
        if (key === "browse" && /时长|时间/.test(text)) {
          if (jobs(r, key).some((j) => j.params?.follow)) {
            d.note = "此号的关注流程单独控制时长，不能直接减半。";
            continue;
          }
          v.seconds = Math.max(10, Math.round((v.seconds ?? 600) / 2));
        } else {
          const m = v.schedule.match(/^every (\d+)([hm])/);
          const minutes = m ? +m[1] * (m[2] === "h" ? 60 : 1) : 120;
          v.schedule =
            minutes % 120 === 0
              ? "every " + minutes / 120 + "h"
              : "every " + Math.max(1, Math.floor(minutes / 2)) + "m";
        }
      }
      const time = text.match(/(?:每次|改为|改成|调到)\s*(\d+)\s*(分钟|秒)/);
      if (key === "browse" && time) v.seconds = +time[1] * (time[2] === "分钟" ? 60 : 1);
      perRow[r.id] = { [key]: /不要|关闭|暂停|取消/.test(text) ? null : v };
    }
    return { ...d, perRow, expand: key };
  }
  return d;
}

export function endOfWeek(offset: number, now = Date.now()) {
  const local = new Date(now + offset * 60000);
  local.setUTCDate(local.getUTCDate() + 7 - ((local.getUTCDay() + 6) % 7));
  return local.setUTCHours(0, 0, 0, 0) - offset * 60000;
}
export type Suggestion = { id: string; title: string; body: string; draft: Draft };
export function suggest(board: Board, offset: (phone: string) => number, now = Date.now()): Suggestion[] {
  const proposals: Suggestion[] = [];
  const eligible = board.rows.filter((r) => capabilities(r.platform).length && !blocked(r) && !paused(r));
  const unplanned = eligible.filter((r) => !r.jobs.some((j) => j.schedule !== "manual") && !r.review);
  for (const t of [presets[0], presets[3]]) {
    const ids = unplanned
      .filter((r) => (r.platform === "xhs" && r.status === "new") === (t === presets[0]))
      .map((r) => r.id);
    if (ids.length)
      proposals.push({
        id: t.name + ids.join("/"),
        title: ids.length + " 个账号还没有日常安排",
        body: "建议采用「" + t.name + "」，只启用平台已有的流程。",
        draft: { ids, template: t, patch: asPatch(t) },
      });
  }
  for (const r of eligible) {
    if (!active(r, "reply")) continue;
    const samples = board.activity.filter(([id, at]) => id === r.id && now - at <= 7 * 86400000 && at <= now);
    const bins = Array.from({ length: 12 }, () => new Set<number>());
    for (const [, at] of samples) {
      const date = new Date(at + offset(r.phone) * 60000);
      bins[Math.floor(date.getUTCHours() / 2)].add(date.getUTCDate());
    }
    const peak = bins.reduce((a, b, i) => (b.size > bins[a].size ? i : a), 0);
    if (bins[peak].size < 3) continue;
    const rule = current(r, "reply")!;
    const hh = (n: number) => String(n).padStart(2, "0") + ":00";
    const start = peak * 2;
    const hour = hh(start + 1);
    if (rule.schedule.includes(hour) || /^every (1h|\d+m)\b/.test(rule.schedule)) continue;
    const schedule = rule.schedule.startsWith("at ")
      ? "at " + [...rule.schedule.slice(3).split(" ")[0].split(","), hour].sort().join(",")
      : "every 1h";
    proposals.push({
      id: r.id + rule.schedule + hour,
      title: "建议调整 " + r.handle + " 的评论检查",
      body:
        "近 7 天有 " +
        bins[peak].size +
        " 天在 " +
        hh(start) +
        "–" +
        hh(start + 2) +
        " 生成了回复草稿。建议" +
        (schedule === "every 1h" ? "改为每小时检查一次。" : "增加 " + hour + " 的检查。"),
      draft: { ids: [r.id], patch: { reply: { ...rule, schedule } }, expand: "reply" },
    });
  }
  return proposals;
}
