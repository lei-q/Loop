import { describe, expect, test } from "bun:test";
import { parseSpecialistReport, specialistReportPrompt } from "../planner/agent-result";

describe("specialist result contract", () => {
  test("parses a valid report and preserves the deliverable", () => {
    const report = parseSpecialistReport(JSON.stringify({
      summary: "建议先改标题",
      evidence: ["近 7 天收藏率下降"],
      uncertainties: ["缺少竞品数据"],
      recommendations: ["准备两个标题版本"],
      deliverables: { titles: ["版本 A", "版本 B"] },
    }), "content-package");
    expect(report).toMatchObject({ kind: "content-package", structured: true, summary: "建议先改标题" });
    expect(report.deliverables).toEqual({ titles: ["版本 A", "版本 B"] });
    expect(report.validationWarning).toBeUndefined();
  });

  test("keeps invalid output visible with an explicit warning", () => {
    const report = parseSpecialistReport("只给了一句结论", "analysis");
    expect(report.structured).toBe(false);
    expect(report.summary).toBe("只给了一句结论");
    expect(report.validationWarning).toBe("specialist_result_schema_invalid");
    expect(report.uncertainties[0]).toContain("结果契约");
  });

  test("states the same fields that the parser requires", () => {
    const prompt = specialistReportPrompt("design-brief");
    for (const field of ["summary", "evidence", "uncertainties", "recommendations", "deliverables"]) {
      expect(prompt).toContain(field);
    }
  });
});
