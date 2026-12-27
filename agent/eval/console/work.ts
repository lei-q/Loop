import { z } from "zod";
import type { Store, Asset } from "./domain";
import type { Row } from "./skill-library";
import type { LensDetail } from "./lens-api";
import { promptEvidence } from "./prompt-evidence";
import { localHead } from "./asset-review";

export type Task = {
  id: string;
  run: string;
  call: number;
  code: string;
  title: string;
  fix: string;
  target: string;
  state: "open" | "review" | "test" | "closed";
  links: string[];
  link: string;
  rev?: string;
  events: {
    at: number;
    op: string;
    who: string;
    note: string;
    test?: string;
    control?: string;
    link?: string;
    rev?: string;
  }[];
};
const text = z.string().trim().max(1500).default("");
const schema = z.object({
  op: z.enum(["create", "start", "note", "submit", "approve", "return", "fail", "pass", "dismiss", "reopen"]),
  id: text,
  run: text,
  code: text,
  call: z.number().int().positive().optional(),
  link: text,
  who: text,
  note: text,
  test: text,
  control: text,
  rev: text,
});
export function taskId(run: string, call: number, code: string) {
  return run + "/" + call + "/" + code;
}
export function candidate(s: Store, link: string, assets: Asset[], rows: Row[]) {
  const a = assets.find((a) => a.id === link && a.prompt);
  if (a) {
    const head = localHead(s, a);
    return head !== a ? head.rev : undefined;
  }
  return rows.find((r) => r.key === link)?.candidate;
}
export function validRevision(s: Store, t: Task, assets: Asset[], rows: Row[]) {
  const row = rows.find((r) => r.key === t.link);
  return t.link === "code" || (!!t.rev && (candidate(s, t.link, assets, rows) ?? row?.current) === t.rev);
}
export async function changeWork(
  s: Store,
  raw: unknown,
  fetch: (run: string) => Promise<LensDetail>,
  catalog: () => { assets: Asset[]; rows: Row[] },
) {
  const a = schema.parse(raw),
    at = Date.now();
  const tasks = (s.work ??= []);
  if (a.op === "create" || a.op === "start") {
    const { assets, rows } = catalog();
    let task: Task;
    if (a.op === "create") {
      const { run, analysis } = await fetch(a.run);
      const f = analysis.findings.find((f) => f.code === a.code && f.call === a.call);
      if (!f) throw Error("这条建议已变化，请重新查看请求");
      const call = run.calls[f.call - 1];
      const parts = call.parts.filter((p) => !f.components.length || f.components.includes(p.id));
      const promptIds = promptEvidence(
        parts,
        assets.filter((a) => a.prompt),
        run.method,
      ).flatMap((p) => p.matches.map((m) => m.id));
      const skills = rows
        .filter(
          (r) =>
            parts.some((p) => p.kind === "技能" && [r.key, r.id].includes(p.id)) ||
            call.decisions.some(
              (d) => d.name === "use_skill" && Object.values((d.args ?? {}) as object).includes(r.id),
            ),
        )
        .map((r) => r.key);
      const links = [...new Set([...skills, ...promptIds])];
      task = {
        id: taskId(run.id, f.call, f.code),
        run: run.id,
        call: f.call,
        code: f.code,
        title: f.title,
        fix: f.fix,
        target: f.target,
        state: "open",
        links,
        link: links.length === 1 ? links[0] : "",
        events: [],
      };
    } else {
      const rev = candidate(s, a.link, assets, rows);
      const asset = assets.find((v) => v.id === a.link && v.prompt);
      if (!asset || !rev || rev !== a.rev) throw Error("候选已变化，请刷新工作台");
      task = {
        id: a.link + "/" + rev,
        run: "",
        call: 0,
        code: "prompt",
        title: asset.prompt!.title,
        fix: "核对原文、变量和改动原因",
        target: "原问题修复，对照场景无退化",
        state: "open",
        links: [a.link],
        link: a.link,
        events: [],
      };
    }
    if (!tasks.some((t) => t.id === task.id)) {
      task.events.push({ at, op: a.op, who: "调试台", note: "创建任务" });
      tasks.unshift(task);
    }
    return;
  }
  const t = tasks.find((t) => t.id === a.id);
  if (!t) throw Error("未找到任务");
  if (!a.note || !a.who || a.who.length > 80) throw Error("请填写经办人和处理说明");
  if (t.state === "closed" ? a.op !== "reopen" : a.op === "reopen") throw Error("请核对归档状态");
  switch (a.op) {
    case "submit": {
      if (t.state !== "open") throw Error("请先退回修改");
      const { assets, rows } = catalog();
      const rev = a.link === "code" ? a.rev : candidate(s, a.link, assets, rows);
      if (!rev || rev !== a.rev) throw Error("请保存候选并刷新，或登记代码版本");
      t.link = a.link;
      t.rev = rev;
      t.state = "review";
      break;
    }
    case "approve":
    case "pass": {
      if (t.state !== (a.op === "approve" ? "review" : "test")) throw Error("请按顺序审核和复测");
      const { assets, rows } = catalog();
      if (!validRevision(s, t, assets, rows)) throw Error("版本已变化或被放弃，请退回重新审核");
      if (a.op === "pass" && (!a.test || !a.control)) throw Error("请记录原场景及对照场景结果");
      t.state = a.op === "approve" ? "test" : "closed";
      break;
    }
    case "return":
    case "fail":
      if ((a.op === "fail" && t.state !== "test") || t.state === "open") throw Error("状态不匹配");
      t.state = "open";
      break;
    case "reopen":
      t.state = "open";
      break;
    case "dismiss":
      t.state = "closed";
      break;
    case "note":
      break;
  }
  t.events.push({ op: a.op, at, who: a.who, note: a.note, test: a.test, control: a.control, link: t.link, rev: t.rev });
}
