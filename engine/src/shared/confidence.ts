/**
 * 置信度（共享内核：知识与技能共用，方案第 7 节）。
 * 成功和失败各自按时间指数衰减后加权；失败权重高于成功，涉及提交点的失败更高。
 * 分数 = (成功加权 + 1) / (成功加权 + 失败加权 + 2)。
 * 可信：分数 ≥ 阈值且有效样本 ≥ 下限；衰减会让长期不用的知识自动降回候选。
 * 所有数值都是建议默认值，待校准（实验校准计划阶段 3）。
 */
export interface ConfidenceParams {
  halfLifeDays: number;
  promoteScore: number;
  minEffectiveSamples: number;
  failureWeight: number;
  commitFailureWeight: number;
}

export const DEFAULT_CONFIDENCE: ConfidenceParams = {
  halfLifeDays: 14,
  promoteScore: 0.8,
  minEffectiveSamples: 3,
  failureWeight: 2,
  commitFailureWeight: 3,
};

export interface Outcome {
  at: number;
  success: boolean;
  durationMs?: number;
  appVersion?: string;
  /** 失败是否涉及提交点（权重更高）。 */
  commit?: boolean;
  /** 同一运行对同一条目的证据只计一次。旧记录可能缺少该字段。 */
  runId?: string;
}

const DAY = 24 * 60 * 60 * 1000;

export class Confidence {
  readonly outcomes: readonly Outcome[];
  private readonly p: ConfidenceParams;

  constructor(outcomes: readonly Outcome[] = [], params: ConfidenceParams = DEFAULT_CONFIDENCE) {
    this.outcomes = Object.freeze([...outcomes]);
    this.p = params;
  }

  record(o: Outcome): Confidence {
    return new Confidence([...this.outcomes, o], this.p);
  }

  /** 按整天衰减：同一天内的结果权重都是 1（否则几分钟前的 3 次成功会因衰减差一点达不到样本下限）。 */
  private decay(at: number, now: number): number {
    const ageDays = Math.floor(Math.max(0, now - at) / DAY);
    return Math.pow(0.5, ageDays / this.p.halfLifeDays);
  }

  weighted(now: number): { success: number; failure: number } {
    let success = 0;
    let failure = 0;
    for (const o of this.outcomes) {
      const d = this.decay(o.at, now);
      if (o.success) success += d;
      else failure += d * (o.commit ? this.p.commitFailureWeight : this.p.failureWeight);
    }
    return { success, failure };
  }

  score(now: number): number {
    const { success, failure } = this.weighted(now);
    return (success + 1) / (success + failure + 2);
  }

  /** 有效样本：按与分数相同的方式衰减后的样本数（不乘失败权重）。 */
  effectiveSamples(now: number): number {
    return this.outcomes.reduce((n, o) => n + this.decay(o.at, now), 0);
  }

  isTrusted(now: number): boolean {
    return this.score(now) >= this.p.promoteScore && this.effectiveSamples(now) >= this.p.minEffectiveSamples;
  }
}
