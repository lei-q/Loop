import type { Component, LensCall } from "../../../shared/lens";
import type { Asset } from "./domain";

export function systemMessages(call: Pick<LensCall, "body">) {
  if (!call.body) return [];
  const { system, messages, instructions } = call.body;
  const blocks = [
    { role: "system", content: system },
    { role: "instructions", content: instructions },
    ...(Array.isArray(messages) ? messages.filter((m) => ["system", "developer"].includes(m?.role)) : []),
  ];
  return blocks.flatMap(({ role, content }) =>
    (Array.isArray(content) ? content : [content])
      .map((c) => (typeof c === "string" ? c : c?.text))
      .filter((text): text is string => typeof text === "string" && !!text)
      .map((text) => ({ role, text })),
  );
}

// A matching ID identifies a source, never proof that today's template ran verbatim.
export function promptEvidence(parts: Component[], catalog: Asset[], method?: string) {
  const byId = new Map(catalog.map((a) => [a.id.slice(7), a]));
  const normalize = (s: string) => s.replaceAll("\r\n", "\n");
  return parts.map((part, index) => {
    const context = !["系统", "技能", "补载", "工具定义"].includes(part.kind);
    const tool = part.kind === "工具定义";
    let text = part.text;
    if (tool && text) {
      try {
        const def = JSON.parse(text);
        text = def.function?.description ?? def.description;
        if (typeof text !== "string") text = undefined;
      } catch {
        text = undefined;
      }
    }
    const body = text && normalize(text);
    const named = tool
      ? ["tool." + part.id, "tool." + part.id + ".sdk", "tool.phone." + part.id, "tool.codex." + part.id]
      : part.kind === "技能" || context
        ? []
        : [part.id];
    const candidates = named.map((id) => byId.get(id)).filter((a): a is Asset => !!a);
    const position = (a: Asset) => {
      const fixed = a.body.split(/\{\{[^{}]+\}\}/)[0];
      return body && fixed.length >= 8 ? body.indexOf(fixed) : -1;
    };
    const entries =
      body && !tool && !candidates.length && ["系统", "任务上下文"].includes(part.kind)
        ? catalog
            .filter((a) => {
              const stage = a.prompt?.stage;
              if (part.kind === "任务上下文" && stage !== (method === "sma_text" ? "宿主任务" : "对话上下文"))
                return false;
              return stage !== "工具说明" && position(a) >= 0;
            })
            .sort((a, b) => position(a) - position(b))
            .filter((a, _, all) => !all.some((b) => b.body.length > a.body.length && b.body.includes(a.body)))
        : candidates;
    const exact = entries.filter((a) => (body ? body === a.body : part.kind !== "工具定义" && part.rev === a.rev));
    const matches = exact.length ? exact : entries;
    const status =
      part.kind === "技能"
        ? "技能正文"
        : !matches.length
          ? context
            ? "动态输入"
            : "未定位模板"
          : exact.length
            ? body
              ? "正文一致"
              : "指纹一致"
            : !body
              ? "仅凭标识"
              : matches.every((a) => body.includes(a.body))
                ? "包含模板"
                : !candidates.length
                  ? "匹配部分原文"
                  : "正文有差异";
    return { part, text, matches, status, index, context: context && !matches.length };
  });
}
