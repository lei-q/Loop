import type { SkillContent } from "../skills/content.ts";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import { canonicalJson } from "./cloud-contract.ts";
import { NAV_LABELS } from "./cloud-profile.ts";

/** 只接受固定导航子集。拒绝坐标、参数、自由标签和额外字段。 */
export function shape(primitive: string, text?: string) {
  if (primitive === "act.back" && !text) return { primitive };
  if (primitive === "act.tap" && text && NAV_LABELS.has(text)) return { primitive, target: { text } };
  return null;
}

/** 对照每条签名样本的请求、执行结果和应用逐步重放，不能只相信最后的 success。 */
export function replay(raw: unknown, appHash: string, content: SkillContent): boolean {
  const f = raw as { appHash: string; expected: { outcome: string }; events: AnyTrajectoryEvent[] };
  if (f?.appHash !== appHash || f.expected?.outcome !== "success" || !Array.isArray(f.events) ||
      !f.events.every(e => e?.payload && typeof e.payload === "object")) return false;
  const end = f.events.at(-1);
  if (f.events[0]?.type !== "RunStarted" || end?.type !== "RunFinished" || end.payload.outcome !== "success") return false;
  let seen = false,
    pending = false,
    index = 0;
  for (const e of f.events.slice(1, -1)) {
    switch (e.type) {
      case "ObservationTaken":
        if (e.payload.package !== appHash) return false;
        seen = true;
        break;
      case "ActionRequested": {
        const action = shape(e.payload.primitive, e.payload.target?.text);
        if (!seen || pending || !action || index >= content.steps.length || canonicalJson(action) !== canonicalJson(content.steps[index]))
          return false;
        pending = true;
        break;
      }
      case "ActionExecuted":
        if (!pending || !e.payload.ok || !e.payload.screen_changed) return false;
        pending = false;
        index++;
        break;
      case "ModelCalled":
        break;
      default:
        return false;
    }
  }
  return !pending && index === content.steps.length;
}
