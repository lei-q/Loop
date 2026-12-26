import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { withSnapshot } from "../knowledge/persistence.ts";
import { basename, dirname } from "node:path";

/**
 * 提案队列（方案 §18.4、P2-13）：系统对自己无权修改的部分提出建议，由人或维护方决定。
 *
 * 三条不变量：
 * 1. 提案必须带证据（哪几次运行、什么现象）与触发条件——空口建议不进队列。
 * 2. 引擎只能提案，不能自己批：决策人只能是用户或维护方。
 * 3. 状态单向：pending → approved / rejected / expired，审过的不再变。
 */

export type ProposalKind = "relax_rule" | "training_data" | "builtin_skill";
export type ProposalState = "pending" | "approved" | "rejected" | "expired";

/** 谁能拍板：用户本人或维护方；引擎不在其中。 */
export type Decider = "user" | "maintainer";

export interface Proposal {
  id: string;
  kind: ProposalKind;
  createdAt: string;
  /** 证据：支撑这条建议的运行与现象。 */
  evidence: { runIds: string[]; summary: string };
  /** 触发条件：什么情况下应该采纳这条建议。 */
  trigger: string;
  state: ProposalState;
  expiresAt: string;
  decidedBy?: Decider;
  decidedAt?: string;
  reason?: string;
}

export type ProposalErrorCode = "missing_evidence" | "not_pending" | "bad_decider" | "unknown_proposal";

export class ProposalError extends Error {
  readonly code: ProposalErrorCode;
  constructor(code: ProposalErrorCode, message: string) {
    super(message);
    this.name = "ProposalError";
    this.code = code;
  }
}

function idFor(input: { kind: ProposalKind; evidence: { summary: string }; trigger: string }): string {
  // 同 kind + 证据摘要 + 触发条件 → 同一条提案：重跑周期不会重复建（createdAt 不进 id）
  return `pr-${createHash("sha256").update(JSON.stringify([input.kind, input.evidence.summary, input.trigger])).digest("hex").slice(0, 12)}`;
}

export class ProposalQueue {
  private readonly items = new Map<string, Proposal>();

  static open(file: string): ProposalQueue {
    const q = new ProposalQueue();
    if (!existsSync(file)) return q;
    for (const p of JSON.parse(readFileSync(file, "utf8")) as Proposal[]) q.items.set(p.id, p);
    return q;
  }

  create(input: {
    kind: ProposalKind;
    createdAt: string;
    evidence: { runIds: readonly string[]; summary: string };
    trigger: string;
    expiresAt: string;
  }): Proposal {
    if (input.evidence.runIds.length === 0 || input.evidence.summary.trim() === "") {
      throw new ProposalError("missing_evidence", "提案必须有证据：至少一次运行，并说明现象");
    }
    const id = idFor(input);
    const existing = this.items.get(id);
    if (existing) return existing;
    const proposal: Proposal = {
      id,
      kind: input.kind,
      createdAt: input.createdAt,
      evidence: { runIds: [...input.evidence.runIds], summary: input.evidence.summary },
      trigger: input.trigger,
      state: "pending",
      expiresAt: input.expiresAt,
    };
    this.items.set(id, proposal);
    return proposal;
  }

  /** 研究模型应答时重新合并队列，保留等待期间完成的审核和周期新增项。 */
  append(file: string, input: Parameters<ProposalQueue["create"]>[0]): Proposal {
    return withSnapshot(dirname(file), writes => {
      const current = ProposalQueue.open(file);
      const proposal = current.create(input);
      writes.set(basename(file), JSON.stringify(current.list(), null, 2));
      this.items.set(proposal.id, proposal);
      return proposal;
    });
  }

  /** 批量创建：逐条走 create，保留内容去重；返回每条对应的提案。 */
  createMany(drafts: readonly { kind: ProposalKind; createdAt: string; evidence: { runIds: readonly string[]; summary: string }; trigger: string; expiresAt: string }[]): Proposal[] {
    return drafts.map((d) => this.create(d));
  }

  /** 过期 + 落盘（周期入口用）；返回这次过期了几条。 */
  expireAndSave(file: string, now: string): number {
    const n = this.expire(now);
    this.save(file);
    return n;
  }

  approve(id: string, decision: { by: Decider; at: string; reason: string }): void {
    this.decide(id, decision, "approved");
  }

  reject(id: string, decision: { by: Decider; at: string; reason: string }): void {
    this.decide(id, decision, "rejected");
  }

  /** 把过了有效期仍未审的标为过期；返回这次过期了几条。 */
  expire(now: string): number {
    let n = 0;
    for (const p of this.items.values()) {
      if (p.state !== "pending") continue;
      if (Date.parse(p.expiresAt) <= Date.parse(now)) {
        p.state = "expired";
        n++;
      }
    }
    return n;
  }

  list(filter: { state?: ProposalState } = {}): Proposal[] {
    const all = [...this.items.values()];
    return filter.state ? all.filter((p) => p.state === filter.state) : all;
  }

  save(file: string): void {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.items.values()], null, 2));
    renameSync(tmp, file);
  }

  private decide(id: string, decision: { by: Decider; at: string; reason: string }, to: "approved" | "rejected"): void {
    // 先看谁在批：引擎自己批是越权，和处理顺序无关
    if (decision.by !== "user" && decision.by !== "maintainer") {
      throw new ProposalError("bad_decider", `提案只能由用户或维护方决定，收到：${String(decision.by)}`);
    }
    const p = this.items.get(id);
    if (!p) throw new ProposalError("unknown_proposal", `没有这条提案：${id}`);
    if (p.state !== "pending") {
      throw new ProposalError("not_pending", `提案 ${id} 已经是 ${p.state}，不能再审`);
    }
    p.state = to;
    p.decidedBy = decision.by;
    p.decidedAt = decision.at;
    p.reason = decision.reason;
  }
}
