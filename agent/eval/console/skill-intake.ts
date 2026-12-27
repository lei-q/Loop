import platforms from "../../../src/loop/platforms.json";
import { main, info, idOf, rev, checked, type Files, type Builtin } from "./skill-files";
import type { Row } from "./skill-library";

const body = (s: string) => s.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim();
function words(text: string) {
  const parts = text.toLowerCase().match(/[a-z0-9_-]+|[\p{Script=Han}]+/gu) ?? [];
  return new Set(
    parts.flatMap((s) => (/^[a-z0-9_-]/.test(s) ? [s] : Array.from(s.slice(1), (_, i) => s.slice(i, i + 2)))),
  );
}
export function recommend(files: Files, rows: Row[]) {
  const m = info(files),
    desc = m.name + " " + m.description,
    content = desc + "\n" + body(files[main] || "").slice(0, 2400);
  const find = (s: string) =>
    platforms.filter(
      (p) =>
        s.toLowerCase().includes(p.name.toLowerCase()) ||
        new RegExp("\\b" + p.id + "\\b", "i").test(s) ||
        (p.id === "channels" && s.includes("视频号")),
    );
  const named = find(desc),
    hits = named.length ? named : find(content);
  const run = platforms.find((p) => m.runs?.startsWith(p.id + "."));
  const platform = run || (hits.length === 1 ? hits[0] : undefined);
  let group = "general",
    reason = "未识别到专用场景，建议先放入通用技能",
    slug = m.name.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 48);
  if (run) {
    group = run.id;
    slug = m.runs!.split(".")[1];
    reason = "声明手机流程 " + m.runs + "，需核对宿主是否已支持";
  } else if (platform && /手机操作|手机自动化|点击.{0,8}按钮|滑动屏幕|真机执行/.test(content)) {
    group = platform.id;
    reason = platform.name + "手机操作，需另行确认执行器绑定";
  } else if (
    platform &&
    (/规则|规范|机制|平台知识|指标|限制|政策|禁忌|攻略|指南/.test(desc) ||
      !/选题|创作|文案|写作|改稿|写稿|标题|脚本/.test(desc))
  ) {
    group = "platforms";
    slug = platform.id;
    reason = "聚焦" + platform.name + "的平台知识，优先核对已有平台资料";
  } else if (/复盘|反思|经验沉淀|自我学习/.test(desc)) {
    group = "learning";
    reason = "用于复盘或积累经验";
  } else if (/自动化|批处理|视频剪辑|自动执行|转码|浏览器操作/.test(desc)) {
    group = "execution";
    reason = "包含工具执行或自动化步骤";
  } else if (/运营|增长|投放|转化|数据分析|内容策略|选题|涨粉/.test(desc)) {
    group = "operations";
    reason = "涉及选题、运营或增长方法";
  } else if (/写作|改稿|创作|文案|写稿|标题/.test(desc)) {
    reason = "内容创作方法，保留独立技能标识";
  }
  const digest = rev(files),
    id = idOf(group + "/" + slug),
    a = words(desc);
  const matches = rows
    .map((r) => {
      const b = words(r.name + " " + r.description);
      const score = (2 * [...a].filter((w) => b.has(w)).length) / Math.max(1, a.size + b.size);
      const identical = r.current === digest || r.candidate === digest;
      const why = identical
        ? "文档完全相同"
        : r.id.toLowerCase() === id.toLowerCase()
          ? "标识已占用"
          : r.name === m.name
            ? "名称相同"
            : score >= 0.26
              ? "名称与描述相似 " + Math.round(score * 100) + "%"
              : "";
      return {
        key: r.key,
        name: r.name,
        why,
        score: identical ? 4 : why === "标识已占用" ? 3 : why === "名称相同" ? 2 : score,
        token: r.token,
        current: r.current,
        blocked: identical
          ? "请复用已有版本"
          : r.archived
            ? "请先恢复"
            : r.draft
              ? "已有候选"
              : !r.builtin
                ? "已删除"
                : "",
      };
    })
    .filter((v) => v.why)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4);
  return { group, slug, reason, matches };
}
export function integrate(b: Builtin, files: Files) {
  const extra = body(files[main] || ""),
    next = { ...b.files };
  if (!extra || !next[main] || next[main].includes(extra)) throw Error("正文为空或已包含在目标中");
  const meta = info(files);
  if (meta.errors.length) throw Error(meta.errors.join("、"));
  for (const [p, v] of Object.entries(files)) {
    if (p === main) continue;
    if (b.flat || Object.keys(next).some((k) => k.toLowerCase() === p.toLowerCase() && (p !== k || next[k] !== v)))
      throw Error("附件冲突，请先手动整理 " + p);
    next[p] = v;
  }
  next[main] = next[main].trimEnd() + "\n\n## " + meta.name + "\n\n" + extra + "\n";
  return checked(next);
}
