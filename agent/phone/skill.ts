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
  const system = phoneSkillSystem({ skill: request.skill, instructions });
  const prompt = JSON.stringify(state);
  const parse = (text: string) => {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("手机技能没有返回完整动作 JSON");
    let action: any;
    try {
      action = JSON.parse(text.slice(start, end + 1));
    } catch {
      throw new Error("手机技能没有返回完整动作 JSON");
    }
    if (typeof action?.kind !== "string") throw new Error("手机技能缺少下一步动作");
    return action;
  };
  let response;
  try {
    response = await phoneJson(router, { screenshotB64, screenshotMime }, system, prompt);
  } catch (error) {
    const message = String(error);
    if (!/输出太长被截断|没有返回内容|没有返回完整动作 JSON|缺少下一步动作/.test(message)) throw error;
    response = await phoneJson(router, { screenshotB64, screenshotMime }, system + "\
上一轮没有交付可解析动作。现在只返回一个完整 JSON 对象，第一字符为 {，最后字符为 }，不要输出思考过程或 Markdown。", prompt, 5000);
  }
  let action;
  try {
    action = parse(response.text);
  } catch (error) {
    if (!/没有返回完整动作 JSON|缺少下一步动作/.test(String(error))) throw error;
    const retry = await phoneJson(router, { screenshotB64, screenshotMime }, system + "\
上一轮没有交付可解析动作。现在只返回一个完整 JSON 对象，第一字符为 {，最后字符为 }，不要输出思考过程或 Markdown。", prompt, 5000);
    action = parse(retry.text);
    response = retry;
  }
  const { text: _text, ...usage } = response;
  return { action, ...usage };
}
