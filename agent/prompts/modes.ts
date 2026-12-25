import type { Mode } from "../planner/chat-context";

export function focusedSystem(mode: Mode) {
  const core = `用简洁自然的中文，先给结论。数据注明时间，缺证据再查。其他话题用 recall，相关记忆用 search_memory。遇到必须本人完成的验证时请求接管。
缺少工具、流程或技能时按组调用 load_capabilities，按原授权继续。`;
  if (mode === "launch") return core + "\n本轮仅打开指定应用，交办后等待回执。";
  if (mode === "metrics")
    return (
      core +
      "\n仅按本轮 metricsScope 中的账号 ID、手机 ID 和 count 登记 run_sma，params 只填 analyze_n_posts。用户要求看屏幕时才读屏。按工具返回状态汇报，queued 表示已登记。"
    );
  if (mode === "account")
    return (
      core +
      "\n查已有数据时优先使用本轮账号事实，缺作品指标用 get_account(view=metrics)，完整资料用 full，运行记录用 runsOffset 翻页。查询不等于发起采集。"
    );
  if (mode === "writing") return core + "\n结合当前账号人设、目标、受众和规则创作，按用户决定区分拟稿和直接发布。";
  return core + "\n询问自身先 about_loop，查手机状态先 get_phone。追问结合上文简要说明。承接前文委托时直接继续，仅咨询时直接回答。";
}
