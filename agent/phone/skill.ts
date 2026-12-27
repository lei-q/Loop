import { livePrompt } from "../../shared/live-prompts";
import { skillSystem, skillActions, profileSync } from "../prompts/phone-skill";
import { type Router, requirePhoneModel } from "../models/router";
import { phoneJson } from "./explore";
import { isAccountSkill } from "./phone-target";

interface SkillRequest {
  instructions: string;
  skill: string;
  app?: string;
  tree: string;
  screenshotB64?: string;
  screenshotMime?: string;
  params: Record<string, unknown>;
  history: unknown[];
  progress: unknown;
  account?: string;
  stepsLeft: number;
}

// Keep chat routing, device protocol and platform knowledge in separate roles.
export function phoneSkillSystem(request: Pick<SkillRequest, "skill" | "instructions">) {
  const rules = request.skill?.endsWith(".profile_sync") && isAccountSkill(request.skill)
    ? profileSync
    : skillActions[request.skill];
  if (!rules) throw new Error("未知手机技能");
  const id = request.skill.endsWith(".profile_sync") ? "profile_sync" : request.skill;
  return [
    livePrompt("phone.skill.base", skillSystem),
    request.instructions,
    livePrompt("phone.skill." + id, rules),
  ].join("\n\n");
}

export async function skillStep(router: Router, request: SkillRequest) {
  requirePhoneModel(router);
  const { instructions, screenshotB64, screenshotMime, ...state } = request;
  const { text, ...usage } = await phoneJson(router, { screenshotB64, screenshotMime },
    phoneSkillSystem({ skill: request.skill, instructions }), JSON.stringify(state));
  const action = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  if (typeof action?.kind !== "string") throw new Error("手机技能缺少下一步动作");
  return { action, ...usage };
}
