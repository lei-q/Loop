import type { SkillContent } from "../skills/content.ts";
import type { PageIndex, StartNavigator } from "./knowledge-adapters.ts";
import type { Planner } from "./loop.ts";
import { ReplayPlanner } from "./replay.ts";

export interface SkillForRun {
  id: string;
  version: string;
  content: SkillContent;
  bundleId?: string;
  environments?: import("../shared/page-features.ts").VerifiedEnvironment[];
}

export class SkillPlanner extends ReplayPlanner {
  constructor(opts: {
    skill: SkillForRun;
    inner: Planner;
    pages?: PageIndex;
    navigator?: StartNavigator;
    applies?: (subgoalId: string) => boolean;
  }) {
    const { skill, ...options } = opts;
    super({
      ...options,
      source: { kind: "skill", id: skill.id, version: skill.version,
        ...(skill.bundleId ? { bundle_id: skill.bundleId } : {}) },
      name: "已按技能「" + skill.content.name + "」",
      app: skill.content.app,
      environments: skill.environments,
      steps: skill.content.steps,
    });
  }

  get deviationInfo(): { step: number; reason: string } | null {
    return this.deviation;
  }
}
