import type { TargetElement } from "../trajectory/events.ts";

/**
 * 技能沙箱（引擎接口契约 §4.3、P2-8）。
 *
 * 技能是**声明式的宏动作**（宿主 YAML 技能收编后的形态），不是任意代码：
 * 沙箱是一个解释器，执行时只给技能一项能力——经原语网关发动作。没有设备、没有文件、没有网络、没有进程。
 * 白名单外的原语（`host.*`、`observe`、任何「直连设备」的写法）一律拒绝，等价于「技能想绕开网关」当场失败。
 *
 * 这不是进程级隔离：将来若要支持任意 JS 技能，需要 QuickJS 或子进程——那是嵌入阶段（M2）的开放问题，
 * 与「技能是宏动作」这个格式决定绑定。见 TASK.md P2-8 备注。
 */

export interface SkillStep {
  /** 从页面图固化的步骤同时携带起点及终点。早期手写技能可省略。 */
  from?: string;
  to?: string;
  primitive: string;
  args?: Record<string, unknown>;
  target?: TargetElement | null;
}

export interface SkillScript {
  id: string;
  version: string;
  steps: readonly SkillStep[];
}

/** 每次执行都带上技能标识：动作进轨迹后能查到它是哪个技能的第几步。 */
export interface SkillVia {
  skill_id: string;
  version: string;
}

export interface SkillExecResult {
  ok: boolean;
  error: string | null;
}

export type SkillExec = (step: SkillStep, via: SkillVia) => Promise<SkillExecResult>;

export class SkillSandbox {
  private readonly exec: SkillExec;
  private readonly allowed: ReadonlySet<string>;

  /**
   * @param exec 注入的原语执行器（实际接到原语网关上）；沙箱自己不持有设备
   * @param allowed 允许的原语名单，来自宿主与引擎共认的原语清单；不给能力就是空集
   */
  constructor(exec: SkillExec, allowed: Iterable<string>) {
    this.exec = exec;
    this.allowed = new Set(allowed);
  }

  async run(script: SkillScript): Promise<{ ok: boolean; steps: number; error?: string }> {
    const via: SkillVia = { skill_id: script.id, version: script.version };
    let steps = 0;
    for (const step of script.steps) {
      if (!this.allowed.has(step.primitive)) {
        return { ok: false, steps, error: `能力被拒：技能不能调用 ${step.primitive}` };
      }
      const r = await this.exec(step, via);
      steps++;
      if (!r.ok) return { ok: false, steps, error: r.error ?? "执行失败" };
    }
    return { ok: true, steps };
  }
}
