import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import { deidentifyEvents, redactText, scrubIdentity, stripEvidence, type RedactionHits } from "./deidentify.ts";

/**
 * 诊断包（引擎接口契约 §4.4、P2-12）：用户主动反馈的问题复现材料。
 *
 * 与提案包的区别是「谁发起」：提案包由维护方流程触发，诊断包由用户发起，
 * 所以必须**先看全文再确认**——没确认一律不发，确认时间早于打包时间的也按没确认处理。
 */

export interface DiagnosticPackage {
  schema: 1;
  createdAt: string;
  runId: string;
  /** 运行的结局与自报，便于维护方先判断是功能问题还是环境问题。 */
  outcome: string;
  selfReported: string;
  /** 用户附的一句话说明（已去标识）。 */
  note?: string;
  /** 各类个人信息被替换了多少条：让用户知道包里被改了什么。 */
  redactions: RedactionHits;
  events: AnyTrajectoryEvent[];
}

export interface DiagnosticPort {
  uploadDiagnostics(pkg: DiagnosticPackage): Promise<void>;
}

export type DiagnosticErrorCode = "not_confirmed" | "stale_confirmation";

export class DiagnosticError extends Error {
  readonly code: DiagnosticErrorCode;
  constructor(code: DiagnosticErrorCode, message: string) {
    super(message);
    this.name = "DiagnosticError";
    this.code = code;
  }
}

export interface DiagnosticApproval {
  by: "user";
  /** 用户确认的时间；必须晚于打包时间。 */
  at: string;
}

export function buildDiagnostic(input: {
  runId: string;
  events: readonly AnyTrajectoryEvent[];
  createdAt: string;
  note?: string;
  names?: readonly string[];
}): DiagnosticPackage {
  const cleaned = deidentifyEvents(input.events, { names: input.names ?? [] });
  const events = stripEvidence(scrubIdentity(cleaned.events));
  const fin = events.find((e) => e.type === "RunFinished");
  // 用户写的说明同样过一遍替换：说明里最常出现手机号、地址
  const note = input.note === undefined ? undefined : redactText(input.note, input.names ?? []).text;
  return {
    schema: 1,
    createdAt: input.createdAt,
    runId: input.runId,
    outcome: fin && fin.type === "RunFinished" ? fin.payload.outcome : "unknown",
    selfReported: fin && fin.type === "RunFinished" ? fin.payload.self_reported : "unknown",
    ...(note ? { note } : {}),
    redactions: cleaned.report.byCategory,
    events,
  };
}

function detail(e: AnyTrajectoryEvent): string {
  if (e.type === "RunStarted") return `任务：${e.payload.task_text}`;
  if (e.type === "ObservationTaken") return `${e.payload.package}/${e.payload.activity}`;
  if (e.type === "ActionRequested") {
    const t = e.payload.target;
    return `${e.payload.primitive} ${t ? (t.text ?? t.content_desc ?? t.label ?? "") : ""}`.trim();
  }
  if (e.type === "ActionExecuted") return e.payload.ok ? "成功" : `失败：${e.payload.error ?? "原因未知"}`;
  if (e.type === "ModelCalled") return e.payload.role;
  return "";
}

/**
 * 全文预览：事件几条就渲染几行，不截断。
 * 用户在确认前看到的就是这个——上传的包与它一一对应。
 */
export function renderDiagnostic(pkg: DiagnosticPackage): string {
  const r = pkg.redactions;
  const removed = [
    ["手机号", r.phone],
    ["身份证", r.id_card],
    ["邮箱", r.email],
    ["订单号", r.order],
    ["地址", r.address],
    ["账号名", r.handle],
    ["姓名", r.name],
  ]
    .filter(([, n]) => (n as number) > 0)
    .map(([k, n]) => `${k} ${n}`)
    .join("、");
  const head = [
    `诊断包 ${pkg.runId} · ${pkg.createdAt}`,
    `结局：${pkg.outcome}（自报 ${pkg.selfReported}）`,
    `已替换的个人信息：${removed || "无"}`,
    ...(pkg.note ? [`用户说明：${pkg.note}`] : []),
    `共 ${pkg.events.length} 条事件，截图与控件树已移除：`,
    "",
  ];
  const body = pkg.events.map((e, i) => `${i + 1}. ${e.type} ${detail(e)}`.trimEnd());
  return [...head, ...body].join("\n");
}

/**
 * 上传前的确认门禁：只有「用户本人确认过这一版」才放行。
 * 拒绝的理由分两种——没确认、确认过期（打包之后又改过内容），便于 UI 给出不同提示。
 */
export async function uploadDiagnostic(pkg: DiagnosticPackage, port: DiagnosticPort, approval: DiagnosticApproval | null): Promise<void> {
  if (!approval || approval.by !== "user") {
    throw new DiagnosticError("not_confirmed", "诊断包需要用户确认后才能上传");
  }
  if (!Number.isFinite(Date.parse(approval.at)) || !Number.isFinite(Date.parse(pkg.createdAt)) || Date.parse(approval.at) < Date.parse(pkg.createdAt)) {
    throw new DiagnosticError("stale_confirmation", "确认时间早于打包时间：用户没有看过这一版，不能上传");
  }
  await port.uploadDiagnostics(pkg);
}
