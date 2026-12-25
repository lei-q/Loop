import type { Observation, Planner, PlannerView } from "../../engine/src/execution/loop.ts";
import type { Evaluation } from "./evaluation.ts";

/** 分别在隔离规划器中注入反例，回退规划器固定返回 give_up。撤回另由安装端重开验证。 */
export async function navigationChecks(
  planner: () => Planner,
  view: PlannerView,
): Promise<Omit<Evaluation["checks"], "rollback">> {
  const obs = view.observation;
  const elements = obs.elements ?? [];
  const fallback = async (patch: Partial<Observation>) => {
    const step = await planner().next({ ...view, observation: { ...obs, ...patch } });
    return step.kind === "give_up";
  };
  const once = planner();
  const first = await once.next(view);
  return {
    oldLayout: await fallback({ fingerprint: "old-layout" }),
    ambiguous: await fallback({ elements: [...elements, ...elements] }),
    inputFocus: await fallback({ inputFocused: true }),
    commit: await fallback({
      elements: elements.map((e) => {
        if (e.text === "搜索") return { ...e, desc: "发送" };
        if (e.desc === "搜索") return { ...e, text: "发送" };
        return e;
      }),
    }),
    crossApp: await fallback({ package: "other.app" }),
    duplicate: first.kind === "act" && !!first.action.replay?.bundle_id && (await once.next(view)).kind === "give_up",
  };
}
