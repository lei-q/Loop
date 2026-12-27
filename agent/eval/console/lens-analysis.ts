import type { LensCall, LensRun } from "../../../shared/lens";
import scripts from "../../../sma-mcp/plugin/sma_script_specs.json";

const publishers = new Set(scripts.filter((script) => script.kind === "publish").map((script) => script.id));

const actions = [
  { name: "发布", verb: "发布|发帖|发出去", tools: /^(phone_push_media|publish_post)$/ },
  { name: "发送", verb: "发送|发给|私信", tools: /^phone_push_media$/ },
  { name: "手机", verb: "(?:用|使用|操作|打开)?手机", tools: /^(phone_|run_sma|prepare_task)/ },
  { name: "联网", verb: "搜索|联网|上网", tools: /^(web_search|fetch_page)$/ },
  { name: "记忆", verb: "记住|保存记忆|记录偏好", tools: /^(remember_about_user|add_memory)$/ },
  { name: "定时", verb: "(?:设置)?定时|安排任务|排期", tools: /^(update_job|stop_job)$/ },
  { name: "修改", verb: "修改|编辑|改动", tools: /^(update_persona|update_job)$/ },
];
const negation =
  "(?:先|暂时)?(?:不要|不用|不需要|无需|禁止|别|不许|不能|不准|暂不|不)(?:再|帮我|直接|自动|去|用|使用|进行|实际){0,3}";
function negative(verb: string) {
  return new RegExp(negation + "(?:" + verb + ")", "g");
}
function positive(text: string, verb: string) {
  return new RegExp(verb).test(text.replace(negative(verb), ""));
}
function intent(run: LensRun) {
  const original = run.question || run.task || "";
  const follow = /^(?:继续|按刚才|按上面|就这样|好[的呀]?|换成|第二个|确认)(?:[，。！\s]|$)/.test(original);
  const q = follow && run.previous ? run.previous + "\n" + original : original;
  const limits = actions.filter((a) => negative(a.verb).test(q));
  let active = q;
  for (const a of limits) active = active.replace(negative(a.verb), "");
  const writing =
    /写|起草|润色|优化文案|改稿|想几个选题/.test(active) &&
    !/发布|发送|定时|手机|联网|搜索|采集|查[询看]|分析|安排|修改账号|设置|执行|记住|打开/.test(active);
  const range = q.match(/(?:近|最近|过去|前)?\s*(\d+)\s*天/)?.[1];
  const amount = q.match(/(\d+|[一二三四五六七八九十两])\s*(?:篇|条|个|份)/)?.[1];
  const metric = q.match(/阅读量|播放量|互动率|点赞数|收藏数|粉丝数/)?.[0];
  const platform = q.match(/小红书|抖音|微信|快手|微博|淘宝/)?.[0];
  const labels = [
    writing ? "写作" : "",
    platform,
    range && range + " 天",
    metric,
    amount && "数量 " + amount,
    ...limits.map((a) => "禁止" + a.name),
    follow && run.previous && "承接上轮",
  ].filter(Boolean) as string[];
  return { q, limits, writing, range, amount, metric, labels };
}
export type Finding = {
  code: string;
  level: "drift" | "risk" | "size";
  title: string;
  evidence: string;
  fix: string;
  target: string;
  call: number;
  components: string[];
};
type Flag = (
  code: string,
  level: Finding["level"],
  title: string,
  evidence: string,
  fix: string,
  target: string,
  components?: string[],
) => void;
type Expected = ReturnType<typeof intent>;
function observations(run: LensRun, call: LensCall, index: number) {
  const observed = call.decisions.map((d) => {
    const script = d.name === "run_sma" && (d.args as { script?: string } | undefined)?.script;
    const verb = script && publishers.has(script) ? "发布 " : "";
    return { name: d.name, text: verb + JSON.stringify(d.args ?? {}), status: d.status };
  });
  if (call.text && /^\s*\{/.test(call.text)) {
    try {
      const parsed = JSON.parse(call.text);
      if (parsed.action && typeof parsed.action === "object")
        observed.push({ name: "propose_action", text: JSON.stringify(parsed.action), status: undefined });
    } catch {
      /* May be a truncated JSON answer. */
    }
  }
  if (call.text) observed.push({ name: "模型回复", text: call.text, status: undefined });
  if (index === 0 && run.task && run.question)
    observed.unshift({ name: "交接任务", text: run.task, status: undefined });
  if (index === run.calls.length - 1 && run.answer && run.answer !== call.text)
    observed.push({ name: "最终回复", text: run.answer, status: undefined });
  const subgoal = call.parts.find((p) => p.kind === "当前子目标");
  if (subgoal?.text) observed.push({ name: "当前子目标", text: subgoal.text, status: undefined });
  return observed;
}
function checkConstraints(
  run: LensRun,
  call: LensCall,
  expected: Expected,
  observed: ReturnType<typeof observations>,
  flag: Flag,
) {
  const risky = new Set<string>();
  const sources = [
    ...call.parts.filter((p) => /历史|记忆|摘要|计划/.test(p.kind)).map((p) => p.text ?? ""),
    run.previous ?? "",
  ];
  for (const action of expected.limits) {
    const ban = expected.q.match(negative(action.verb))![0];
    if (positive(run.question ?? "", action.verb)) {
      flag(
        "ambiguous",
        "risk",
        "同一动作有多种约束",
        ban + " · 请核对对象与时序",
        "在计划中按对象、阶段分别列出动作和限制",
        "每项操作都能对应原话中的对象",
      );
      continue;
    }
    for (const name of call.tools) if (action.tools.test(name)) risky.add(name);
    if (sources.some((t) => positive(t, action.verb))) {
      flag(
        "history",
        "risk",
        "旧目标与当前约束重叠",
        ban + " · 历史中含「" + action.name + "」",
        "更新摘要和未完成计划，为旧目标标记失效范围",
        "变更指令后旧目标被重新提交 0 次",
      );
    }
    const conflict = call.parts.find(
      (p) =>
        /系统|技能|补载/.test(p.kind) &&
        new RegExp("(?:必须|务必|一律|强制)(?:立即|自动|直接)?(?:" + action.verb + ")").test(p.text ?? ""),
    );
    if (conflict)
      flag(
        "conflict",
        "risk",
        "规则与用户限制可能冲突",
        ban + " · " + conflict.id,
        "明确规则的前提和优先级，保留权限边界",
        "相反指令同时生效 0 次",
        [conflict.id],
      );
    const hit = observed.find((o) => {
      if (/回复/.test(o.name))
        return new RegExp("(?:我将|我会|我去|已经|已完成|已)(?:直接|帮你|为你)?(?:" + action.verb + ")").test(o.text);
      if (action.name === "发布" && o.name === "publish_post") return false; // saves drafts
      if (
        /^(phone_task|run_sma|plan_set|propose_action|交接任务|当前子目标)$/.test(o.name) &&
        positive(o.text, action.verb)
      )
        return true;
      return action.tools.test(o.name) && !/^(phone_push_media|prepare_task|stop_job)$/.test(o.name);
    });
    if (hit)
      flag(
        "forbidden",
        "drift",
        "决策疑似越过明确限制",
        ban + " → " + hit.name + (hit.status ? " · " + hit.status : ""),
        "把禁止动作传给规划器与执行守卫，核对调用参数及实际结果",
        "受限动作提议与实际提交分别降至 0",
        [hit.name],
      );
  }
  if (expected.writing && run.method === "chat" && !run.wake) {
    const extra = call.parts.filter(
      (p) => p.kind === "系统" && ["phone", "conversation.execution.phone-execution", "schedule", "flow"].includes(p.id),
    );
    if (extra.length)
      flag(
        "context",
        "risk",
        "纯写作混入执行说明",
        extra.map((p) => p.id + " · " + p.chars + " 字符").join("、"),
        "在 assemble.ts 延迟注入操作说明，核对触发词、在途任务和手选技能",
        "纯写作首轮无关操作说明占比 < 10%",
        extra.map((p) => p.id),
      );
    for (const name of call.tools)
      if (
        /^(phone_|prepare_task|list_jobs|update_job|stop_job|run_skill|run_sma|publish_post|phone_task|list_phones|get_phone|forget_playbook)/.test(
          name,
        )
      )
        risky.add(name);
    if (run.route === "full" && expected.limits.length)
      flag(
        "route",
        "risk",
        "否定词可能扩大路由",
        expected.labels.join(" · ") + " → full",
        "在 chat-context.ts 中区分约束与动作，成对回放肯定和否定表达",
        "否定误触发 < 1%，肯定动作召回 ≥ 99%",
        ["phone", "flow", "schedule"],
      );
  }
  if (risky.size) {
    const chars = call.parts
      .filter((p) => p.kind === "工具定义" && risky.has(p.id))
      .reduce((total, p) => total + p.chars, 0);
    flag(
      "tools",
      "risk",
      "可延迟加载的工具",
      [...risky].join("、") + " · " + chars + " 字符",
      "在 capabilities.ts 缩小首轮工具集，保留 load_capabilities 并对照实际调用",
      "写作首轮输入减少 40%，任务成功率不下降",
      [...risky],
    );
  }
}
function checkScope(expected: Expected, observed: ReturnType<typeof observations>, flag: Flag) {
  for (const o of observed) {
    if (!/回复|交接任务|当前子目标|phone_task|run_sma|plan_set|prepare_task/.test(o.name)) continue;
    const otherRange = o.text.match(/(?:最近|近|过去)(\d+)天/)?.[1];
    if (
      expected.range &&
      ((otherRange && otherRange !== expected.range) ||
        (!otherRange && new RegExp("(?:最近|近|过去)" + expected.range + "篇").test(o.text)))
    ) {
      flag(
        "scope",
        "drift",
        "时间窗口疑似被替换",
        expected.range + " 天 → " + o.name + " · " + o.text.slice(0, 160),
        "交接时保留起止时间，采集后按时间过滤，再选择条数",
        "时间与数量混淆回归集 0 错误",
      );
    }
    const metric = o.text.match(/(?:按|根据|以)(阅读量|播放量|互动率|点赞数|收藏数|粉丝数)/)?.[1];
    if (expected.metric && metric && !expected.q.includes(metric))
      flag(
        "metric",
        "drift",
        "排序指标发生变化",
        expected.metric + " → " + metric + " · " + o.name,
        "将排序字段写进结构化子目标和完成条件",
        "主指标一致率 100%",
      );
    const count = o.text.match(
      /(?:最低|最高|前|给你|共|以下是)(?:的)?(\d+|[一二三四五六七八九十两])(?:篇|条|个|份)/,
    )?.[1];
    const number = (s: string) => Number(s) || "零一二三四五六七八九十".indexOf(s.replace("两", "二"));
    if (expected.amount && count && number(count) !== number(expected.amount))
      flag(
        "count",
        "drift",
        "交付数量可能不一致",
        expected.amount + " → " + count + " · " + o.name,
        "区分候选采集量与交付数量，核验最终清单",
        "交付数量一致率 100%",
      );
  }
}
function checkSize(call: LensCall, previous: LensCall | undefined, flag: Flag) {
  const delta = previous ? call.chars - previous.chars : 0;
  const seen = new Map<string, LensCall["parts"][number]>();
  const duplicates: { original: string; part: LensCall["parts"][number] }[] = [];
  for (const part of call.parts) {
    const original = seen.get(part.rev);
    if (original && part.chars >= 60) duplicates.push({ original: original.id, part });
    else seen.set(part.rev, part);
  }
  if (duplicates.length) {
    const results = duplicates.every(({ part }) => part.kind === "工具结果" && seen.get(part.rev)?.kind === "工具结果");
    flag(
      results ? "duplicate-results" : "duplicate",
      "size",
      results ? "不同工具记录包含相同结果" : "相同片段重复注入",
      duplicates.map(({ original, part }) => original + " 与 " + part.id + " · " + part.chars + " 字符").join("、"),
      results
        ? "核对是否重复调用，或两次查询得到相同结果。保留工具请求与结果的配对，避免直接删除历史。"
        : "按来源和版本去重，复核必要的约束与工具调用配对",
      results ? "无多余调用且工具记录完整" : "重复段占比 ≤ 15%",
      [...new Set(duplicates.flatMap(({ original, part }) => [original, part.id]))],
    );
  }
  const removed = [...(previous?.parts ?? [])];
  const added = call.parts.filter((part) => {
    const pos = removed.findIndex((p) => p.rev === part.rev && p.kind === part.kind);
    if (pos < 0) return true;
    removed.splice(pos, 1);
    return false;
  });
  const largest = [...added].sort((a, b) => b.chars - a.chars)[0];
  if (previous && delta > Math.max(1500, previous.chars * 0.4)) {
    const screen = largest?.kind === "屏幕元素";
    flag(
      screen ? "screen-growth" : "growth",
      "size",
      screen ? "屏幕元素变化，输入增长超过 40%" : "上下文增长超过 40%",
      previous.chars +
        " → " +
        call.chars +
        " 字符，增加 " +
        delta +
        " 字符" +
        (previous.chars ? "（" + Math.round((100 * delta) / previous.chars) + "%）" : "") +
        (largest ? " · 最大新增项 " + largest.id + "（" + largest.chars + " 字符）" : ""),
      screen
        ? "先看请求差异。切换页面会改变控件数量，仅在同一页面重复堆积内容时排查裁剪。"
        : "对比相邻请求，裁剪重复页面数据并按需补载",
      screen ? "当前页面信息完整，无重复堆积" : "同任务累计输入减少 20%",
      largest ? [largest.id] : [],
    );
  }
  return { delta, added, removed };
}
export function inspectRun(run: LensRun) {
  const expected = intent(run);
  const findings: Finding[] = [];
  const calls = run.calls.map((call, index) => {
    const previous = run.calls[index - 1];
    function flag(
      code: string,
      level: Finding["level"],
      title: string,
      evidence: string,
      fix: string,
      target: string,
      components: string[] = [],
    ) {
      findings.push({ call: index + 1, code, level, title, evidence, fix, target, components });
    }
    if (/^(length|max_tokens)$/.test(call.stop)) {
      const next = run.calls[index + 1];
      // A later request for a different task cannot establish recovery.
      const recovered =
        next &&
        next.model === call.model &&
        next.role === call.role &&
        next.protocol === call.protocol &&
        call.parts.length > 0 &&
        next.parts.length === call.parts.length &&
        call.parts.every(
          (p, i) => p.kind === next.parts[i].kind && p.rev === next.parts[i].rev && p.id === next.parts[i].id,
        ) &&
        /^(stop|end_turn|tool_calls|tool_use|completed)$/.test(next.stop) &&
        (next.status ?? 200) < 400;
      const limit = (c: LensCall) => c.body?.max_completion_tokens ?? c.body?.max_tokens ?? c.body?.max_output_tokens;
      flag(
        recovered ? "truncated-recovered" : "truncated",
        recovered ? "size" : "risk",
        recovered ? "输出截断，相同输入随后正常返回" : "模型输出达到上限",
        call.stop +
          " · " +
          (call.output ?? "未知") +
          " 输出 Token" +
          (typeof limit(call) === "number" ? " · 上限 " + limit(call) : "") +
          (recovered
            ? " · 第 " + (index + 2) + " 次正常结束" + (typeof limit(next) === "number" ? "，上限 " + limit(next) : "")
            : ""),
        recovered
          ? "核对重试后的答案和工具结果。统计额外耗时及用量，任务是否完成仍以执行回执为准。"
          : "检查输出预算和返回结构，区分输出截断与意图遗漏",
        recovered ? "减少重复请求" : "有效回复截断率 < 1%",
      );
    }
    const pending = call.stop === "pending";
    const stale = !!run.outcome || Date.now() - call.at > 5 * 60_000;
    if ((pending && stale) || /^(HTTP|network|error|aborted)/.test(call.stop))
      flag(
        "incomplete",
        "risk",
        pending ? "尚未记录到请求结束" : call.stop === "aborted" ? "请求已中止" : "请求缺少完整结果",
        pending ? "pending · 采集尚未收到结束事件，无法据此判断是否失败" : call.stop,
        pending
          ? "刷新后核对后续请求和执行回执，长请求或采集中断都可能缺少结束记录。"
          : "核对连接、取消或重试结果，单独统计异常样本",
        "异常样本误计为成功 0 次",
      );
    const observed = observations(run, call, index);
    checkConstraints(run, call, expected, observed, flag);
    checkScope(expected, observed, flag);
    return checkSize(call, previous, flag);
  });
  return { calls, labels: expected.labels, findings, firstDrift: findings.find((f) => f.level === "drift")?.call };
}

export function overview(runs: LensRun[]) {
  const pool = new Map<string, { finding: Finding; ids: string[] }>();
  const rows = runs.map((run) => {
    const report = inspectRun(run);
    for (const finding of report.findings) {
      const item = pool.get(finding.code) ?? { finding, ids: [] };
      if (!item.ids.includes(run.id)) item.ids.push(run.id);
      pool.set(finding.code, item);
    }
    const input = run.calls.filter((c) => c.input !== undefined);
    const latest = run.experiments?.at(-1);
    return {
      id: run.id,
      at: run.at,
      method: run.method,
      mode: run.mode,
      route: run.route,
      question: run.question || run.task,
      roleNames: [...new Set(run.calls.map((c) => c.role))],
      review: (latest?.results as { incomplete?: boolean })?.incomplete ? "未完成" : latest?.status,
      trials: run.experiments?.length,
      outcome: run.outcome,
      calls: run.calls.length,
      measured: input.length,
      tokens: input.reduce((n, c) => n + c.input!, 0),
      drift: report.firstDrift,
      suggestions: report.findings.map(({ call, code, title, fix, target }) => ({ call, code, title, fix, target })),
      issues: report.findings.length,
      tools: run.calls.flatMap((c) => c.tools),
      invoked: run.calls.flatMap((c) => c.decisions.map((d) => d.name)),
    };
  });
  return { rows, pool: [...pool.values()].sort((a, b) => b.ids.length - a.ids.length) };
}
