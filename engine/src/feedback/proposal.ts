import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import type { SkillStep } from "../skills/sandbox.ts";
import { deidentifyEvents, stripEvidence } from "./deidentify.ts";

/**
 * 提案包（引擎接口契约 §4.4、P2-11）：把一次或几次运行连同技能、统计打成给维护方复核的包。
 *
 * 两条硬约束：
 * 1. 先过去标识管道，再过残留检查——包是会离开端侧的，不干净就不打。
 * 2. **只带事件与文字，不带截图与控件树原件**：人脸、聊天记录都在图里，规则盖不住。
 *    把 blob 引用剥成 null，包里就没有可还原的图像。
 */

export interface ProposalCase {
  runId: string;
  events: AnyTrajectoryEvent[];
  expected: { outcome: "success" | "fail" };
}

export interface ProposalSkill {
  id: string;
  version: string;
  steps: readonly SkillStep[];
}

export interface ProposalPackage {
  schema: 1;
  createdAt: string;
  skill?: ProposalSkill;
  cases: ProposalCase[];
  stats: { runs: number; success: number; failure: number; modelCalls: number };
  /** 给用户/维护方看的一句话概要（内容已经去标识）。 */
  preview: string;
}

type Outcome = "success" | "fail";

export function buildProposal(input: {
  skill?: ProposalSkill;
  runs: ReadonlyArray<{ runId: string; events: readonly AnyTrajectoryEvent[]; outcome: Outcome }>;
  createdAt: string;
  /** 姓名清单：没有可靠格式，只能由调用方给（来自账号资料）。 */
  names?: readonly string[];
}): ProposalPackage {
  const cases: ProposalCase[] = [];
  let modelCalls = 0;
  for (const run of input.runs) {
    const cleaned = deidentifyEvents(run.events, { names: input.names ?? [] });
    const events = stripEvidence(cleaned.events);
    modelCalls += events.filter((e) => e.type === "ModelCalled").length;
    cases.push({ runId: run.runId, events, expected: { outcome: run.outcome } });
  }
  const success = cases.filter((c) => c.expected.outcome === "success").length;
  const failure = cases.length - success;
  const head = input.skill ? `技能 ${input.skill.id} ${input.skill.version} · ` : "";
  return {
    schema: 1,
    createdAt: input.createdAt,
    ...(input.skill ? { skill: input.skill } : {}),
    cases,
    stats: { runs: cases.length, success, failure, modelCalls },
    preview: `${head}${cases.length} 次运行（${success} 成功 / ${failure} 失败）· ${modelCalls} 次模型调用`,
  };
}

/**
 * 离线回放一条用例：用调用方给的裁判（规则验收即可）重跑一遍，结果必须与用例里写的期望一致。
 * 包在离开端侧前先自己跑一遍——跑不通说明事件不完整或被改过，不该上传。
 */
export function replayCase(c: ProposalCase, judge: (events: readonly AnyTrajectoryEvent[]) => { pass: boolean }): { ok: boolean; reason: string } {
  const verdict = judge(c.events);
  const expectedPass = c.expected.outcome === "success";
  if (verdict.pass === expectedPass) return { ok: true, reason: "回放结果与期望一致" };
  return { ok: false, reason: `回放结果与期望不一致：期望 ${c.expected.outcome}，回放判为 ${verdict.pass ? "通过" : "不通过"}` };
}
