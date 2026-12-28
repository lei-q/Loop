import { z } from "zod";
import type { assemble } from "../prompts/assemble";
import type { Mode } from "./chat-context";

// Group membership controls discovery, never permission. Only names already admitted by the host are staged.
const groups = {
  account: ["account_channels", "account_task", "get_account", "list_accounts", "list_jobs", "about_loop", "PureShowWidget"],
  memory: ["get_account", "list_accounts", "update_persona", "add_memory", "delete_memory", "remember_about_user"],
  phone: ["get_phone", "list_phones", "phone_screen", "phone_task", "phone_task_result", "phone_task_stop", "prepare_task", "adb_shell", "forget_playbook", "phone_push_media", "publish_post"],
  flow: ["list_skills", "run_skill", "propose_action", "sma_search", "sma_describe", "run_sma", "get_phone", "list_phones", "get_account", "list_accounts"],
  schedule: ["list_jobs", "update_job", "stop_job", "propose_action", "list_skills", "get_account", "list_accounts"],
  plan: ["plan_set", "plan_update"],
  writing: ["publish_post", "PureShowWidget", "get_account"],
  research: ["research_pages", "account_channels", "account_task", "save_research", "get_account", "list_accounts", "PureShowWidget"],
  skills: ["use_skill", "skill_file", "list_skills"],
  computer: ["inspect_capabilities", "computer_task", "computer_task_stop"],
  xhs: [],
  extensions: ["install_extension"],
};
export type Capability = keyof typeof groups;
const names = Object.keys(groups) as Capability[];
export const loadSchema = z.strictObject({
  groups: z.array(z.enum(names)).min(1).optional(),
});
export const LOAD_HELP = "按需指定 groups 补载工具和说明，可多次调用。account 实时账号读取与选端，plan 多步骤任务清单，phone 手机操作，flow 流程脚本，schedule 定时，research 网页与运营研究，computer 电脑与文件，memory 记忆，writing 写作，xhs 小红书规则，skills 技能，extensions 扩展。仅需全部时省略。加载不执行操作，不扩大授权。";

const groupedTools = new Set<string>(Object.values(groups).flat());
const focused: Record<Exclude<Mode, "full">, string[]> = {
  answer: ["about_loop", "get_phone", "list_phones"],
  account: ["get_account", "list_accounts", "list_jobs", "get_phone", "PureShowWidget"],
  metrics: ["get_account", "get_phone", "prepare_task", "phone_screen", "run_sma"],
  writing: ["get_account", "list_accounts", "use_skill", "skill_file", "PureShowWidget"],
  launch: ["get_phone", "list_phones", "phone_task", "phone_task_stop", "prepare_task"],
};

function toolsFor(selected: Set<Capability>) {
  const tools = new Set<string>();
  for (const group of selected) {
    for (const name of groups[group]) tools.add(name);
  }
  return (name: string) => tools.has(name) || (selected.has("extensions") && name.startsWith("mcp__"));
}

type Policy = ReturnType<typeof assemble>;
export function initialTools(mode: Mode, available: string[], policy: Policy) {
  const keep = new Set(["set_title", "recall", "search_memory", "load_capabilities", "goal_status"]);
  if (mode !== "full") {
    for (const name of focused[mode]) keep.add(name);
    return available.filter(name => keep.has(name));
  }
  // Preserve explicitly selected skill tools, including local and web tools.
  for (const name of ["get_account", "get_phone", "list_phones", "about_loop", "PureShowWidget"]) keep.add(name);
  const selected = toolsFor(policy.groups);
  return available.filter(name => keep.has(name) || selected(name) ||
    (!name.startsWith("mcp__") && !groupedTools.has(name)));
}

/** One mutable working set per model run. Both transports expose additions on the next step. */
export function capabilityLoader(policy: Policy, initial: string[], available: string[], flows: () => string) {
  const active = new Set(initial);
  const remaining = new Set(policy.pending);
  let sentFlows = policy.groups.has("flow");
  let expanded = false;
  function load({ groups: requested }: z.infer<typeof loadSchema>) {
    const selected = new Set(requested ?? names);
    // Late phone/schedule discovery must see the same script options as a full turn.
    // Only expose tools already admitted by the host (including wake/consent filters).
    if (available.includes("run_sma") && (selected.has("phone") || selected.has("schedule"))) {
      selected.add("flow");
    }
    const matches = toolsFor(selected);
    const added = available.filter(name => !active.has(name) && (!requested || matches(name)));
    const parts = [...remaining].filter(part => !requested || selected.has(part.group));
    const includeFlows = !sentFlows && (selected.has("flow") || selected.has("schedule"));
    const result = {
      loaded: true,
      ...(parts.length ? { instructions: parts.map(part => part.text).join("\n\n") } : {}),
      ...(includeFlows ? { flows: flows() } : {}),
    };
    for (const name of added) active.add(name);
    for (const part of parts) remaining.delete(part);
    sentFlows ||= includeFlows;
    expanded = true;
    return { added, parts, result };
  }
  return { active, load, get expanded() { return expanded; } };
}
