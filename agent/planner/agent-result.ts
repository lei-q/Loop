import { z } from "zod";
import type { AgentOutputKind } from "./agent-profiles";

export interface SpecialistReport {
  kind: AgentOutputKind;
  structured: boolean;
  summary: string;
  evidence: string[];
  uncertainties: string[];
  recommendations: string[];
  deliverables: unknown;
  validationWarning?: string;
}

const ReportShape = z.object({
  summary: z.string().min(1),
  evidence: z.array(z.string()).default([]),
  uncertainties: z.array(z.string()).default([]),
  recommendations: z.array(z.string()).default([]),
  deliverables: z.unknown().default(null),
});

function jsonPart(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

export function parseSpecialistReport(text: string, kind: AgentOutputKind): SpecialistReport {
  const parsed = ReportShape.safeParse(jsonPart(text));
  if (parsed.success) return { kind, structured: true, ...parsed.data };
  const summary = text.trim() || "专业 Agent 没有返回内容";
  return {
    kind,
    structured: false,
    summary,
    evidence: [],
    uncertainties: ["专业 Agent 没有按结果契约返回，LOOP 需要人工检查这段内容。"],
    recommendations: [],
    deliverables: null,
    validationWarning: "specialist_result_schema_invalid",
  };
}

export function specialistReportPrompt(kind: AgentOutputKind): string {
  return `你负责的交付类型是 ${kind}。最后只输出一个 JSON 对象，不要输出 Markdown 代码围栏。对象必须包含 summary、evidence、uncertainties、recommendations、deliverables。summary 是结论，evidence 是事实依据数组，uncertainties 是缺失信息或不确定性数组，recommendations 是给 LOOP 的建议数组，deliverables 放可以直接交付的内容。`;
}
